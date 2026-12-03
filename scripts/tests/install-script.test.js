/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// Qwen Code の「インストール／リリース配布」まわりのスクリプト群をまとめて検証するテスト。
// 対象は大きく 4 種類:
//   1. インストーラー本体 scripts/installation/install-qwen-standalone.{sh,bat,ps1} と
//      アンインストーラー uninstall-qwen-standalone.{sh,ps1}（ソース文字列の検査と、実際に実行する E2E）
//   2. スタンドアロン配布アーカイブ（Node.js/Bun ランタイム同梱の qwen-code-<target>.tar.gz/.zip）を作る
//      scripts/create-standalone-package.js / scripts/build-standalone-release.js
//   3. ホスティング用インストーラー資産を作る scripts/build-hosted-installation-assets.js と
//      リリース成果物を検証する scripts/verify-installation-release.js（SSRF 対策のホスト判定を含む）
//   4. GitHub Actions のリリースワークフロー（.github/workflows/release.yml 等）の配線
// 【補足】vitest（Java の JUnit に相当）で書かれた Node.js の ESM テスト。CI では
// scripts/tests 配下のテストとして実行される。テストの多くは「スクリプトのソースに特定の文字列が
// 含まれる／含まれない」を確認する“ソース固定（pin）”テストで、リファクタで重要な防御処理が
// 消えたときに CI を赤くするための回帰ガードになっている。
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

// 【補足】vi.importActual() は「モックされていない本物のモジュール」を取得する vitest の API。
// 他のテスト設定で node:fs などがモックされても影響を受けないよう、実ファイル操作用に本物を使う。
// トップレベル await はファイルが ESM（"type": "module"）なので使える（CommonJS では不可）。
const {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} = await vi.importActual('node:fs');
const { execFileSync, spawnSync } = await vi.importActual('node:child_process');
const crypto = await vi.importActual('node:crypto');
const { tmpdir } = await vi.importActual('node:os');
const path = await vi.importActual('node:path');
const { pathToFileURL } = await vi.importActual('node:url');
const readScript = (path) => readFileSync(path, 'utf8');
// 【補足】テスト対象スクリプトは動的 import（await import(url)）で読み込むため、
// ファイルパスを file:// 形式の URL に変換しておく（ESM の import は URL 指定が確実なため）。
const standaloneReleaseScriptUrl = pathToFileURL(
  path.resolve('scripts/build-standalone-release.js'),
).href;
const standalonePackageScriptUrl = pathToFileURL(
  path.resolve('scripts/create-standalone-package.js'),
).href;
const hostedInstallationScriptUrl = pathToFileURL(
  path.resolve('scripts/build-hosted-installation-assets.js'),
).href;
const installationReleaseVerificationScriptUrl = pathToFileURL(
  path.resolve('scripts/verify-installation-release.js'),
).href;
const releaseScriptUtilsUrl = pathToFileURL(
  path.resolve('scripts/release-script-utils.js'),
).href;
// These E2E cases execute the Unix shell installer and POSIX symlink behavior.
// Windows batch behavior has separate Windows-only E2E coverage below.
//
// 日本語
// この E2E ケースは Unix のシェルインストーラーと POSIX のシンボリックリンク挙動を実際に実行する。
// Windows のバッチ（.bat）の挙動は、後述の Windows 専用 E2E で別途カバーしている。
// 【補足】itOnUnix / itOnWindows は「その OS でだけ実行し、他では skip する」it の別名。
const itOnUnix = process.platform === 'win32' ? it.skip : it;
const itOnWindows = process.platform === 'win32' ? it : it.skip;
// The POSIX fixture helpers shell out to the `zip` and `unzip` binaries.
// Local minimal images may omit them, but CI must keep the archive-safety
// cases active.
//
// 日本語
// POSIX 用のフィクスチャ（テスト用データ）作成ヘルパーは `zip` / `unzip` コマンドを外部実行する。
// ローカルの最小構成イメージにはこれらが無いことがあるが、CI ではアーカイブ安全性のテストを
// 必ず有効にしておく必要がある（だから CI で zip が無ければ skip せずエラーにする）。
const zipAvailable =
  process.platform === 'win32' ||
  (spawnSync('zip', ['--version']).error === undefined &&
    spawnSync('unzip', ['-v']).error === undefined);
if (process.env.CI && process.platform !== 'win32' && !zipAvailable) {
  throw new Error(
    '`zip`/`unzip` missing on a CI host; archive tests would skip.',
  );
}
const itWithZip = zipAvailable ? it : it.skip;
const itOnUnixWithZip = zipAvailable ? itOnUnix : it.skip;

// 【補足】インストーラースクリプト本体（.sh / .bat / .ps1）のソースを文字列として読み、
// 必要な機能・安全策が入っていること、古い方式（nvm 導入や npm prefix 書き換え等）が
// 戻っていないことを固定するテスト群。実行はしない（実行する E2E は後半の describe）。
describe('installation scripts', () => {
  // 【補足】Linux/macOS 用インストーラーが「軽量」であること＝nvm のインストールや
  // ~/.npmrc の書き換えなど、ユーザー環境を大きく変える処理を含まないことを確認する。
  // 一方で Node.js 22 以上の要求、npm パッケージ指定、ロゴ表示などの必須要素は含むこと。
  it('keeps the Linux/macOS installer lightweight', () => {
    const script = readScript(
      'scripts/installation/install-qwen-standalone.sh',
    );

    expect(script).not.toContain('install_nvm');
    expect(script).not.toContain('install_nvm.sh');
    expect(script).not.toContain('nvm install');
    expect(script).not.toContain('NVM_NODEJS_ORG_MIRROR');
    expect(script).not.toContain('npm config set prefix');
    expect(script).not.toContain('clean_npmrc_conflict');
    expect(script).not.toContain('.npmrc');
    expect(script).not.toContain('.npm-global');
    expect(script).not.toMatch(/^\s*exec\s+qwen\s*$/m);
    expect(script).not.toContain('--print-env');
    expect(script).not.toMatch(/brew install node@\d+/);
    expect(script).toContain('brew install node');
    expect(script).toContain(
      '--source may only contain letters, numbers, dot, underscore, or dash',
    );
    expect(script).toContain('Node.js 22 or newer is required');
    expect(script).toContain('npm_package_spec()');
    expect(script).toContain('@qwen-code/qwen-code@latest');
    expect(script).toContain('Installing Qwen Code version:');
    expect(script).toContain('print_logo');
    expect(script).toContain('supports_truecolor()');
    expect(script).toContain('COLORTERM');
    expect(script).toContain('installed successfully, to start:');
    expect(script).toContain('cd <project>');
    expect(script).toContain('uninstall-qwen-standalone.sh');
    expect(script).not.toContain('rm -rf $(shell_quote "${install_dir}")');
  });

  // 【補足】code-server 方式（ランタイム同梱アーカイブを落として展開する方式）のインストールに
  // 必要な機能がシェルスクリプトに揃っているかを確認する。主な観点:
  //   - --method/--mirror/--base-url/--archive オプション
  //   - SHA256SUMS によるチェックサム検証、アーカイブ内の危険なパス／シンボリックリンク拒否
  //   - Aliyun ミラー失敗時は GitHub ミラー、さらに失敗したら npm へフォールバック
  //   - curl/wget のタイムアウト・リトライ設定、Ctrl+C 時にダウンロードプロセスを kill する処理
  //   - シェルの rc ファイルへの PATH 追記ブロック（begin/end マーカー付き）
  it('supports code-server-style standalone install on Linux/macOS', () => {
    const script = readScript(
      'scripts/installation/install-qwen-standalone.sh',
    );

    expect(script).toContain('--method METHOD');
    expect(script).toContain('--mirror MIRROR');
    expect(script).toContain('--base-url URL');
    expect(script).toContain('--archive PATH');
    expect(script).toContain('install_standalone()');
    expect(script).toContain('install_npm()');
    expect(script).toContain('detect_target()');
    expect(script).toContain('verify_checksum()');
    expect(script).toContain(
      'SHA256SUMS not found at ${checksum_file}; cannot verify archive',
    );
    expect(script).toContain('awk -v archive_name');
    expect(script).not.toContain(
      'grep -E "(^|[[:space:]])[*]?${archive_name}$"',
    );
    expect(script).toContain('validate_archive_contents()');
    expect(script).toContain('Archive contains unsafe path');
    expect(script).toContain('qwen-code-${target}');
    expect(script).toContain('*.tar.xz)');
    expect(script).toContain('METHOD="${METHOD:-detect}"');
    expect(script).toContain('must start with https://');
    expect(script).toContain('Falling back to npm installation');
    expect(script).toContain('standalone_status=$?');
    expect(script).toContain('[[ "${standalone_status}" -eq 2 ]]');
    expect(script).toMatch(
      /Aliyun standalone archive not found; retrying GitHub mirror\.[\s\S]*checksum_source="\$\{base_url\}\/SHA256SUMS"[\s\S]*MIRROR="github"/,
    );
    expect(script).toMatch(
      /archive_url="\$\{github_fallback_base_url\}\/\$\{archive_name\}"[\s\S]*checksum_source="\$\{github_fallback_base_url\}\/SHA256SUMS"[\s\S]*MIRROR="github"[\s\S]*Aliyun standalone archive download failed; retrying GitHub mirror\./,
    );
    expect(script).toContain(
      'Standalone install failed. Retry with --method npm',
    );
    expect(script).not.toContain('ln -sf "${INSTALL_LIB_DIR}/bin/qwen"');
    expect(script).toContain('shell_quote()');
    expect(script).toContain('exec ${quoted_qwen_bin} "\\$@"');
    expect(script).toContain('validate_version()');
    expect(script).toContain('validate_install_path');
    expect(script).toContain('validate_https_url "${NPM_REGISTRY}"');
    expect(script).toContain('qwen-code/node/bin/node');
    expect(script).toContain(
      'Archive contains symlinks or hardlinks; refusing to install',
    );
    expect(script).toContain('not a Qwen Code standalone install');
    expect(script).toContain(
      'Return 2 only when a standalone archive is unavailable',
    );
    expect(script).toContain('npm fallback also failed');
    expect(script).toContain(
      'unzip -q "${archive_path}" -d "${destination}" || return 1',
    );
    expect(script).toContain(
      'tar -xzf "${archive_path}" -C "${destination}" || return 1',
    );
    expect(script).toContain(
      'curl -fL --retry 2 --connect-timeout 15 --max-time 300 --progress-bar "${url}" -o "${destination}"',
    );
    expect(script).not.toContain('--trace-ascii');
    expect(script).not.toContain('mkfifo');
    expect(script).not.toContain('qwen_install_$$');
    expect(script).toContain(
      'curl -fsSL --retry 2 --connect-timeout 10 --max-time 30 "${url}"',
    );
    expect(script).toContain('wget -q "${wget_args[@]}" -O - "${url}"');
    expect(script).toContain(
      'wget --progress=bar:force:noscroll "${wget_args[@]}" "${url}" -O "${destination}"',
    );
    expect(script).toMatch(
      /wget --progress=bar:force:noscroll "\$\{wget_args\[@\]\}" "\$\{url\}" -O "\$\{destination\}" &[\s\S]{0,120}ACTIVE_DOWNLOAD_PID=\$!/,
    );
    expect(script).toMatch(
      /wget "\$\{wget_args\[@\]\}" "\$\{url\}" -O "\$\{destination\}" &[\s\S]{0,120}ACTIVE_DOWNLOAD_PID=\$!/,
    );
    expect(script).toContain('wget_args+=(--read-timeout=300)');
    expect(script).toContain(
      'curl -fsL --retry 1 --connect-timeout 10 --max-time "${timeout}"',
    );
    expect(script).toContain('wget_args+=(--read-timeout=30)');
    expect(script).toContain('Downloading ${archive_name}');
    expect(script).not.toContain(
      'curl -fsSL --retry 2 "${url}" -o "${destination}"',
    );
    expect(script).not.toContain(
      'wget -q --tries=3 "${url}" -O "${destination}"',
    );
    expect(script).toContain('TEMP_DIRS+=');
    expect(script).toContain('validate_github_repo()');
    expect(script).toContain(
      'QWEN_INSTALL_GITHUB_REPO must be in owner/repo format',
    );
    expect(script).toContain('set -gx PATH ${quoted_install_bin_dir} \\$PATH');
    expect(script).toContain('export PATH=${quoted_install_bin_dir}:\\$PATH');
    expect(script).toContain('Unsupported shell for automatic PATH update');
    expect(script).toContain('# Qwen Code PATH block begin');
    expect(script).toContain('# Qwen Code PATH block end');
    expect(script).toContain('probe_url_available()');
    expect(script).toContain('/latest/VERSION');
    expect(script).toContain('resolve_aliyun_version_path()');
    expect(script).toContain('retrying GitHub mirror');
    expect(script).toContain('entry="${entry//\\\\//}"');
    expect(script).toContain('restore_stale_install_backup()');
    expect(script).toContain(
      'restore_stale_install_backup "${old_install_dir}" "${INSTALL_LIB_DIR}"',
    );
    expect(script).toContain('ACTIVE_DOWNLOAD_PID=""');
    expect(script).toContain('restore_cursor >&2');
    expect(script).toContain(
      'kill "${ACTIVE_DOWNLOAD_PID}" 2>/dev/null || true',
    );
    expect(script).not.toContain(
      'rm -rf "${new_install_dir}" "${old_install_dir}" "${wrapper_tmp}"',
    );
    expect(script).not.toContain('-print -quit');
  });

  // 【補足】Windows 用バッチインストーラーも同様に軽量であること（Node.js を直接インストール
  // する等の重い処理を含まない）と、危険な削除コマンドが残っていないことを確認する。
  it('keeps the Windows installer lightweight', () => {
    const script = readScript(
      'scripts/installation/install-qwen-standalone.bat',
    );

    expect(script).not.toContain('InstallNodeJSDirectly');
    expect(script).not.toContain('node-v!NODE_VERSION!');
    expect(script).not.toContain('msiexec');
    expect(script).toContain('Invoke-WebRequest');
    expect(script).toContain(
      '& $curl --connect-timeout 15 --max-time 300 --retry 2 -#fSLo',
    );
    expect(script).toContain(
      '& $curl --connect-timeout 15 --max-time 300 --retry 2 -fsSLo',
    );
    expect(script).toContain('-TimeoutSec 300');
    expect(script).toContain('$request.Timeout = 10000');
    expect(script).toContain('$request.ReadWriteTimeout = 30000');
    expect(script).not.toContain('PowerShell (Administrator)');
    expect(script).not.toContain('echo INFO: Installation source: %SOURCE%');
    expect(script).not.toMatch(/^\s*call\s+qwen\s*$/m);
    expect(script).toContain(':ValidateSource');
    expect(script).toContain(':PrintUsage');
    expect(script).toContain('findstr /R');
    expect(script).toContain(
      '--source may only contain letters, numbers, dot, underscore, or dash',
    );
    expect(script).toContain('Node.js 22 or newer is required');
    expect(script).toContain('Please install Node.js');
    expect(script).toContain(':NpmPackageSpec');
    expect(script).toContain('@qwen-code/qwen-code@latest');
    expect(script).toContain('Installing Qwen Code version:');
    expect(script).toContain('QWEN CODE');
    expect(script).toContain(
      'Qwen Code !INSTALLED_VERSION! installed successfully, to start:',
    );
    expect(script).toContain('cd ^<project^>');
    expect(script).toContain('uninstall-qwen-standalone.ps1');
    expect(script).toContain('QWEN_VERSION_POINTER_FILE');
    expect(script).toContain('QWEN_NORMALIZED_VERSION_FILE');
    expect(script).toContain('NORMALIZED_VERSION_FILE');
    expect(script).toContain(
      '[IO.File]::ReadAllText($env:QWEN_VERSION_POINTER_FILE)',
    );
    expect(script).toContain(
      '[IO.File]::WriteAllText($env:QWEN_NORMALIZED_VERSION_FILE',
    );
    expect(script).toContain('set "QWEN_VERSION_VALUE=!VERSION!"');
    expect(script).toContain(
      "$value -match '^v?[0-9]+\\.[0-9]+\\.[0-9]+([.-][A-Za-z0-9]+)*$'",
    );
    expect(script).not.toContain(
      'findstr /R /C:"^[0-9][0-9]*\\.[0-9][0-9]*\\.[0-9][0-9]*[A-Za-z0-9.-]*$"',
    );
    expect(script).not.toContain('[A-Za-z0-9][A-Za-z0-9.-]*$');
    expect(script).not.toContain('rmdir /S /Q "!SUMMARY_INSTALL_DIR!"');
    expect(script).not.toContain('del /F /Q "!INSTALLED_BIN!"');
  });

  // 【補足】Windows バッチ版のスタンドアロンインストール機能を確認する。Get-FileHash や
  // certutil に頼らずチェックサムを検証すること、ファイル名の完全一致で SHA256SUMS を引くこと、
  // ARM64 を検出対象にしない（npm にフォールバックさせる）ことなどを固定する。
  // readBatchRoutine() はバッチ内の :Label から次のラベルまでを切り出すヘルパー（ファイル末尾参照）。
  it('supports code-server-style standalone install on Windows', () => {
    const script = readScript(
      'scripts/installation/install-qwen-standalone.bat',
    );
    const verifyChecksum = readBatchRoutine(script, 'VerifyChecksum');

    expect(script).toContain('--method METHOD');
    expect(script).toContain('--mirror MIRROR');
    expect(script).toContain('--base-url URL');
    expect(script).toContain('--archive PATH');
    expect(script).toContain(':InstallStandalone');
    expect(script).toContain(':InstallNpm');
    expect(script).toContain(':VerifyChecksum');
    expect(script).toContain(
      'SHA256SUMS not found at !CHECKSUM_FILE!; cannot verify archive',
    );
    expect(script).not.toContain('Get-FileHash');
    expect(script).toContain('tokens=1,2');
    expect(script).toContain('CHECKSUM_NAME');
    expect(script).toContain('if "!CHECKSUM_NAME!"=="!ARCHIVE_NAME!"');
    expect(script).not.toContain('findstr /C:"!ARCHIVE_NAME!"');
    expect(script).not.toContain('certutil -hashfile');
    expect(script).toContain('qwen-code-!TARGET!.zip');
    expect(script).toContain(
      'if /i "!PROCESSOR_ARCHITECTURE!"=="AMD64" set "TARGET=win-x64"',
    );
    expect(script).not.toContain('if /i "%PROCESSOR_ARCHITECTURE%"=="AMD64"');
    expect(script).toContain('Expand-Archive');
    expect(script).toContain('$env:QWEN_DOWNLOAD_URL');
    expect(script).toContain('$env:QWEN_ARCHIVE_FILE');
    expect(script).toContain(
      'if defined QWEN_INSTALL_ROOT set "INSTALL_BASE=!QWEN_INSTALL_ROOT!"',
    );
    expect(script).not.toContain('%QWEN_INSTALL_ROOT%');
    expect(script).toContain('set "QWEN_VALIDATE_INSTALL_BASE=!INSTALL_BASE!"');
    expect(script).toContain(
      'installer options contain unsafe command characters',
    );
    expect(script).not.toContain('-EncodedCommand');
    expect(verifyChecksum).toContain('[IO.File]::OpenRead');
    expect(verifyChecksum).toContain(
      '[Security.Cryptography.SHA256]::Create()',
    );
    expect(verifyChecksum).toContain('.ComputeHash($stream)');
    expect(verifyChecksum).toContain("-cnotmatch '\\A[0-9A-F]{64}\\z'");
    expect(verifyChecksum).toContain('[Console]::Write($hash)');
    expect(verifyChecksum).toContain('SHA-256 calculation failed: ');
    expect(verifyChecksum).not.toMatch(/ReadAllBytes|ReadToEnd/);
    expect(verifyChecksum).toContain(
      'powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command',
    );
    expect(verifyChecksum.indexOf('finally')).toBeGreaterThan(-1);
    expect(verifyChecksum).toContain('$stream.Dispose()');
    expect(verifyChecksum).toContain('$sha256.Dispose()');
    expect(verifyChecksum.indexOf('$stream.Dispose()')).toBeLessThan(
      verifyChecksum.indexOf('$sha256.Dispose()'),
    );
    expect(verifyChecksum).not.toContain('2^>nul');
    expect(script).toContain('QWEN_VALIDATE_OPTIONS_SCRIPT');
    expect(script).toContain('$unsafe = [char[]](10,13,33,34');
    expect(script).toContain(
      'powershell -NoProfile -ExecutionPolicy Bypass -File "!QWEN_VALIDATE_OPTIONS_SCRIPT!"',
    );
    expect(script).toContain('if "!INSTALL_BASE:~1,2!"==":/"');
    expect(script).toContain('if "!INSTALL_DIR:~1,2!"==":/"');
    expect(script).toContain('if "!INSTALL_BIN_DIR:~1,2!"==":/"');
    expect(script).toContain(':ValidateVersion');
    expect(script).toContain(
      'call :ValidateHttpsUrlVar "NPM_REGISTRY" "--registry"',
    );
    expect(script).toContain('$curl = $env:QWEN_INSTALL_CURL_EXE');
    expect(script).toContain('QWEN_INSTALL_CURL_EXE');
    expect(script).toContain('Get-Command curl.exe -CommandType Application');
    expect(script).toContain(
      '--connect-timeout 15 --max-time 300 --retry 2 -#fSLo',
    );
    expect(script).toContain(
      '--connect-timeout 15 --max-time 300 --retry 2 -fsSLo',
    );
    expect(script).toContain('Invoke-WebRequest');
    expect(script).toContain('-TimeoutSec 300');
    expect(script).toContain(
      '[Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls13',
    );
    expect(script).toContain(
      '$request = [Net.WebRequest]::Create($env:QWEN_CHECK_URL)',
    );
    expect(script).toContain("Headers.Add('Range', 'bytes=0-0')");
    expect(script).toContain('must start with https://');
    expect(script).toContain('Falling back to npm installation');
    expect(script).toContain('set "STANDALONE_STATUS=!ERRORLEVEL!"');
    expect(script).toContain('if !STANDALONE_STATUS! EQU 2');
    expect(script).toContain('Archive is empty: %~1');
    expect(script).toContain('set "ARG_KEY=%~1"');
    expect(script).toContain('set "ARG_HAS_INLINE_VALUE=0"');
    expect(script).toContain('if "!ARG_HAS_INLINE_VALUE!"=="1"');
    expect(script).toContain('if /i "!ARG_KEY!"=="--version"');
    expect(script).toContain('$value -match');
    expect(script).toContain('QWEN_INSTALL_GITHUB_REPO');
    expect(script).toContain(
      'QWEN_INSTALL_GITHUB_REPO must be in owner/repo format',
    );
    expect(script).toContain(
      'Standalone install failed. Retry with --method npm',
    );
    expect(script).toContain('qwen-code\\node\\node.exe');
    expect(script).toContain('Archive contains symlinks or reparse points');
    expect(script).toContain('unsafe path with control character');
    expect(script).toContain('Failed to update !PATH_SCOPE! PATH');
    expect(script).toContain("$ErrorActionPreference = 'Stop'; try");
    expect(script).toContain('catch { exit 1 }');
    expect(script).toContain('PRE_INSTALL_QWENS_LIST');
    expect(script).toContain('QWEN_INSTALL_ROOT');
    expect(script).toContain('npm fallback also failed');
    expect(script).toContain('echo Downloading !ARCHIVE_NAME!');
    expect(script).toContain(':CreateTempFile');
    expect(script).toContain('/latest/VERSION');
    expect(script).toContain(':ResolveAliyunVersionPath');
    expect(script).toContain(':UseGithubFallbackBaseUrl');
    expect(script).toContain('retrying GitHub mirror');
    expect(script).toContain('endlocal & set "PATH=%INSTALL_BIN_DIR%;%PATH%"');
    expect(script).not.toContain(
      'endlocal & set "PATH=!INSTALL_BIN_DIR!;%PATH%"',
    );
    expect(script).toContain(
      'if /i "!METHOD!"=="detect" exit /b 2\r\n        exit /b 1',
    );
    expect(script).toContain(':RestoreStaleInstallBackup');
    expect(script).toContain('call :RestoreStaleInstallBackup');
    expect(script).not.toContain(
      'ERROR: Failed to remove stale backup directory',
    );
    expect(script).toContain('call :ValidateRawEnvironmentOptions');
    expect(script).toContain('$rawNames = @(');
    expect(script).toContain("'QWEN_INSTALL_VERSION'");
    expect(script.indexOf('$rawNames = @(')).toBeLessThan(
      script.indexOf('set "QWEN_VALIDATE_VERSION=!VERSION!"'),
    );
    expect(script).toContain('set "ARCHIVE_NAME=qwen-code-!TARGET!.zip"');
    expect(script).toContain('Keep :DetectTarget in sync with RELEASE_TARGETS');
    // ARM64 is intentionally not detected: RELEASE_TARGETS has no win-arm64
    // entry, so we want :DetectTarget to fall through to the unsupported-arch
    // branch and let the caller fall back to npm.
    //
    // 日本語
    // ARM64 はあえて検出しない: RELEASE_TARGETS に win-arm64 が無いため、:DetectTarget は
    // 「未対応アーキテクチャ」の分岐に落ちて、呼び出し側が npm インストールにフォールバックするのが正しい。
    expect(script).not.toContain(
      'if /i "!PROCESSOR_ARCHITECTURE!"=="ARM64" set "TARGET=win-arm64"',
    );
    expect(script).not.toContain('%RANDOM%');
  });

  // 【補足】.bat ファイルは cmd.exe の都合で改行が CRLF でないと誤動作することがあるため、
  // .gitattributes で eol=crlf が指定されていること、実ファイルに LF だけの行が無いことを確認する。
  it('checks out the Windows standalone batch installer with CRLF line endings', () => {
    const attrs = execFileSync(
      'git',
      [
        'check-attr',
        'eol',
        '--',
        'scripts/installation/install-qwen-standalone.bat',
      ],
      { encoding: 'utf8' },
    );

    expect(attrs).toContain(
      'scripts/installation/install-qwen-standalone.bat: eol: crlf',
    );

    const script = readScript(
      'scripts/installation/install-qwen-standalone.bat',
    );
    const bareLfLines = script
      .split(/(?<=\n)/)
      .filter((line) => line.endsWith('\n') && !line.endsWith('\r\n'));
    expect(bareLfLines).toHaveLength(0);
  });

  // 【補足】以下 3 つはテスト用ヘルパー自体のテスト。Windows の環境変数名は大文字小文字を
  // 区別しないが、Node の env オブジェクトでは PATH と Path が別キーになり得るため両方に設定する。
  it('prepends fake Windows tools to both PATH casings', () => {
    const fakeBin = 'C:\\qwen-test-bin';

    const env = prependWindowsPath(fakeBin);

    expect(env.PATH).toMatch(/^C:\\qwen-test-bin;/);
    expect(env.Path).toMatch(/^C:\\qwen-test-bin;/);
  });

  // 【補足】偽の curl.cmd（URL に応じて固定の応答を返すスタブ）が正しく作られることを確認する。
  // destination が第 2 引数（%~2）から取られることなど、スタブ自体のバグを防ぐ。
  it('creates a fake Windows curl command script', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-curl-helper-'));

    try {
      const fakeCurl = createFakeWindowsCurlCommand(tmpDir);

      expect(fakeCurl).toBe(path.join(tmpDir, 'curl.cmd'));
      expect(readScript(fakeCurl)).toContain('QWEN_FAKE_CURL_LOG');
      expect(readScript(fakeCurl)).toContain(
        '/releases/qwen-code/latest/VERSION',
      );
      expect(readScript(fakeCurl)).toContain('set "destination=%~2"');
      expect(readScript(fakeCurl)).not.toContain('set "destination=%~1"');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 【補足】prepareWindowsCommand() が PROCESSOR_ARCHITECTURE 等の上書き値を
  // 「set "KEY=VALUE" && ...」の形でコマンド先頭に注入し、元の環境変数側の同名キーを
  // 大文字小文字を無視して取り除くことを確認する（cmd.exe 経由だと env 指定だけでは確実に
  // 上書きできないため）。
  it('injects Windows command overrides case-insensitively', () => {
    const prepared = prepareWindowsCommand(
      'call "C:\\tools\\install-qwen-standalone.bat"',
      {
        Path: 'C:\\fake-bin',
        PROCESSOR_ARCHITECTURE: 'AMD64',
        PROCESSOR_ARCHITEW6432: '',
        PSModulePath: 'C:\\PowerShell\\7\\Modules',
      },
      {
        Path: 'C:\\Windows\\System32',
        processor_architecture: 'ARM64',
        PROCESSOR_ARCHITEW6432: 'ARM64',
        psmodulepath: 'C:\\WindowsPowerShell\\Modules',
      },
    );

    expect(prepared.command).toBe(
      'set "PROCESSOR_ARCHITECTURE=AMD64" && set "PROCESSOR_ARCHITEW6432=" && set "PSModulePath=C:\\PowerShell\\7\\Modules" && call "C:\\tools\\install-qwen-standalone.bat"',
    );
    expect(prepared.env).toEqual({
      Path: 'C:\\fake-bin',
      QWEN_NO_MODIFY_PATH: '1',
    });
  });

  // 【補足】バッチから PowerShell で検証スクリプトを実行する際、一時ファイルに .ps1 拡張子が
  // 付くことを確認する（PowerShell は .ps1 以外のファイルを -File で実行できないため）。
  it('creates PowerShell validation scripts with a ps1 extension', () => {
    const script = readScript(
      'scripts/installation/install-qwen-standalone.bat',
    );

    expect(script).toContain(
      'call :CreateTempFile "qwen-validate-options" ".ps1"',
    );
    expect(script).toContain(
      "($env:QWEN_TEMP_FILE_PREFIX + '-' + [IO.Path]::GetRandomFileName() + $env:QWEN_TEMP_FILE_EXTENSION)",
    );
  });
});

// 【補足】scripts/release-script-utils.js の共通ユーティリティ（SHA256SUMS の解析、
// CLI 引数パーサー parseArgs、エラー送出 fail）の単体テスト。リリース系スクリプト全体で共有される。
describe('release-script-utils', () => {
  // 【補足】BOM（先頭の \uFEFF）、空行、CRLF、バイナリモード記号「*」付きの行が混在しても
  // ファイル名 → ハッシュ値の Map として正しく読めることを確認する。
  it('parses SHA256SUMS with BOM, empty lines, and CRLF', async () => {
    const { parseSha256Sums } = await import(releaseScriptUtilsUrl);

    const checksums = parseSha256Sums(
      `\uFEFF${'a'.repeat(64)}  install-qwen-standalone.sh\n\n${'b'.repeat(64)} *install-qwen-standalone.bat\r\n${'c'.repeat(64)}  install-qwen-standalone.ps1\n`,
    );

    expect(checksums.get('install-qwen-standalone.sh')).toBe('a'.repeat(64));
    expect(checksums.get('install-qwen-standalone.bat')).toBe('b'.repeat(64));
    expect(checksums.get('install-qwen-standalone.ps1')).toBe('c'.repeat(64));
  });

  // 【補足】ハッシュが 64 桁の16進でない等の不正行は、黙って無視せず行番号付きで例外にする。
  it('rejects malformed SHA256SUMS entries', async () => {
    const { parseSha256Sums } = await import(releaseScriptUtilsUrl);

    expect(() =>
      parseSha256Sums('short-hash  install-qwen-standalone.sh\n'),
    ).toThrow(/Malformed SHA256SUMS line 1/);
  });

  // 【補足】同じファイル名が 2 回出てきたら、どちらを信じるか曖昧になるので例外にする。
  it('rejects duplicate SHA256SUMS entries', async () => {
    const { parseSha256Sums } = await import(releaseScriptUtilsUrl);
    const first = 'a'.repeat(64);
    const second = 'b'.repeat(64);

    expect(() =>
      parseSha256Sums(
        `${first}  install-qwen-standalone.sh\n${second}  install-qwen-standalone.sh\n`,
      ),
    ).toThrow(/Duplicate SHA256SUMS entry for: install-qwen-standalone\.sh/);
  });

  // 【補足】parseArgs の定義 defs は「オプション名 → { key: 結果オブジェクトのキー名, type }」。
  // type が 'value' なら値を取り、'flag' なら true になる。ここでは --key=value 形式を確認。
  it('supports --key=value form in parseArgs', async () => {
    const { parseArgs } = await import(releaseScriptUtilsUrl);
    const defs = {
      '--out-dir': { key: 'outDir', type: 'value' },
      '--verbose': { key: 'verbose', type: 'flag' },
    };

    const args = parseArgs(['--out-dir=/tmp/build', '--verbose'], defs);
    expect(args.outDir).toBe('/tmp/build');
    expect(args.verbose).toBe(true);
    expect(args.help).toBe(false);
  });

  it('supports --key value form in parseArgs', async () => {
    const { parseArgs } = await import(releaseScriptUtilsUrl);
    const defs = { '--out-dir': { key: 'outDir', type: 'value' } };

    const args = parseArgs(['--out-dir', '/tmp/build'], defs);
    expect(args.outDir).toBe('/tmp/build');
  });

  // 【補足】未知オプションや値の欠落（--out-dir の直後が別オプションや「-」始まりの値を含む）を
  // エラーにする。値の取り違えでリリース先ディレクトリを誤るのを防ぐため。
  it('rejects unknown options and missing values', async () => {
    const { parseArgs } = await import(releaseScriptUtilsUrl);
    const defs = { '--out-dir': { key: 'outDir', type: 'value' } };

    expect(() => parseArgs(['--unknown'], defs)).toThrow(
      /Unknown option: --unknown/,
    );
    expect(() => parseArgs(['--out-dir'], defs)).toThrow(
      /--out-dir requires a value/,
    );
    expect(() => parseArgs(['--out-dir='], defs)).toThrow(
      /--out-dir requires a value/,
    );
    expect(() => parseArgs(['--out-dir', '--help'], defs)).toThrow(
      /--out-dir requires a value/,
    );
    expect(() => parseArgs(['--out-dir=-tmp'], defs)).toThrow(
      /--out-dir requires a value/,
    );
  });

  it('rejects --key=value for flag-type options', async () => {
    const { parseArgs } = await import(releaseScriptUtilsUrl);
    const defs = { '--verbose': { key: 'verbose', type: 'flag' } };

    expect(() => parseArgs(['--verbose=true'], defs)).toThrow(
      /--verbose does not accept a value/,
    );
  });

  it('recognises -h and --help without definitions', async () => {
    const { parseArgs } = await import(releaseScriptUtilsUrl);

    expect(parseArgs(['--help'], {}).help).toBe(true);
    expect(parseArgs(['-h'], {}).help).toBe(true);
    expect(() => parseArgs(['--help=anything'], {})).toThrow(
      /--help does not accept a value/,
    );
  });

  it('fail() wraps messages with ERROR: prefix', async () => {
    const { fail } = await import(releaseScriptUtilsUrl);
    expect(() => fail('something went wrong')).toThrow(
      'ERROR: something went wrong',
    );
  });
});

// 【補足】以下の STUB_* は、ホスティング用インストーラー生成スクリプトの「入力ソース検査」を
// テストするための最小限の偽インストーラー本文。必須パターン（--version の解釈など）だけを含む。
const STUB_BAT_CONTENT =
  '@echo off\r\n' +
  'set "VERSION=%QWEN_INSTALL_VERSION%"\r\n' +
  'set "REPAIR_PATH=%QWEN_INSTALL_REPAIR_PATH%"\r\n' +
  'set "PATH_SCOPE=%QWEN_INSTALL_PATH_SCOPE%"\r\n' +
  'if "%VERSION%"=="" set "VERSION=latest"\r\n' +
  'set "VERSION=latest"\r\n' +
  'if "%~1"=="--version" set "VERSION=%~2"\r\n' +
  'if /i "%~1"=="--repair-path" set "REPAIR_PATH=1"\r\n' +
  'set "ARG_KEY=%~1"\r\n' +
  'if /i "!ARG_KEY!"=="--path-scope" set "PATH_SCOPE=%~2"\r\n';

const STUB_SH_CONTENT =
  '#!/usr/bin/env bash\n' +
  'VERSION="${QWEN_INSTALL_VERSION:-latest}"\n' +
  'case "$1" in --version) shift; VERSION="$1" ;; --version=*) VERSION="${1#*=}" ;; esac\n';

const STUB_UNINSTALL_SH_CONTENT =
  '#!/usr/bin/env bash\n' +
  'is_qwen_standalone_install_dir() { return 0; }\n' +
  'remove_shell_path_entry() { :; }\n' +
  'QWEN_UNINSTALL_PURGE=""\n';

const STUB_UNINSTALL_PS1_CONTENT =
  'function Test-QwenStandaloneInstallDir { return $true }\n' +
  'function Remove-PathEntryFromAllScopes { }\n' +
  'function Remove-CurrentCmdPathShim { }\n' +
  '$env:QWEN_UNINSTALL_PURGE = ""\n';

// 【補足】スタンドアロン配布アーカイブの作成・リリース処理を検証するテスト群（このファイルで最大）。
// 関係するスクリプト:
//   - scripts/create-standalone-package.js: 1 ターゲット分のアーカイブを作る（dist/ + ランタイム同梱）
//   - scripts/build-standalone-release.js: Node.js/Bun ランタイムをダウンロードし全ターゲット分を作る
//   - scripts/build-hosted-installation-assets.js: Web 配信用インストーラー一式＋SHA256SUMS を作る
//   - scripts/verify-installation-release.js: リリース成果物（ローカル or URL）を検証する
// dist/ を書き換えるテストは ensureMinimalDist() で本物の dist/ を退避し、finally で復元する。
describe('standalone release packaging', () => {
  // 【補足】package.json の npm scripts と各スクリプトファイルの存在、および各スクリプトに
  // 重要な処理（許可リスト、ランタイム検証、チェックサム）が含まれていることを固定する。
  it('defines a standalone packaging script', () => {
    const packageJson = JSON.parse(readScript('package.json'));

    expect(packageJson.scripts['package:standalone']).toBe(
      'node scripts/create-standalone-package.js',
    );
    expect(packageJson.scripts['package:standalone:release']).toBe(
      'node scripts/build-standalone-release.js',
    );
    expect(packageJson.scripts['package:hosted-installation']).toBe(
      'node scripts/build-hosted-installation-assets.js',
    );
    expect(packageJson.scripts['verify:installation-release']).toBe(
      'node scripts/verify-installation-release.js',
    );
    expect(packageJson.scripts['package:installation-assets']).toBeUndefined();
    expect(existsSync('scripts/create-standalone-package.js')).toBe(true);
    expect(existsSync('scripts/build-standalone-release.js')).toBe(true);
    expect(existsSync('scripts/build-hosted-installation-assets.js')).toBe(
      true,
    );
    expect(existsSync('scripts/verify-installation-release.js')).toBe(true);
    expect(existsSync('scripts/build-installation-assets.js')).toBe(false);

    const packageScript = readScript('scripts/create-standalone-package.js');
    expect(packageScript).toContain('Copyright 2025 Qwen Team');
    expect(packageScript).toContain("'bundled/qc-helper/docs'");
    expect(packageScript).toContain('DIST_ALLOWED_ENTRIES');
    expect(packageScript).toContain('Unexpected dist asset');
    expect(packageScript).toContain('topLevelDistEntryForPath(outDir)');
    expect(packageScript).toContain("path.join(packageRoot, 'package.json')");
    expect(packageScript).toContain('validateNodeRuntime');
    expect(packageScript).toContain('copyNodeRuntimeEntry');
    expect(packageScript).toContain('symlink cycle');
    expect(packageScript).toContain('refusing to write empty SHA256SUMS');
    expect(packageScript).toContain('--skip-checksums');
    expect(packageScript).toContain('--native-modules-dir');
    expect(packageScript).toContain('dereference: true');
    expect(packageScript).toContain('fs.createReadStream');
    expect(packageScript).toContain('Expand-Archive');
    expect(packageScript).toContain('Compress-Archive');

    const releaseScript = readScript('scripts/build-standalone-release.js');
    expect(releaseScript).toContain('Copyright 2025 Qwen Team');
    expect(releaseScript).toContain('https://nodejs.org/dist/v${nodeVersion}');
    expect(releaseScript).toContain('SHASUMS256.txt');
    expect(releaseScript).toContain('verifyNodeArchive');
    // Archive names come from the shared standaloneArchiveName() helper so the
    // -opentui-preview flavor suffix stays consistent across release scripts.
    //
    // 日本語
    // アーカイブ名は共通ヘルパー standaloneArchiveName() から生成する。こうすることで
    // 「-opentui-preview」フレーバー（派生版）の接尾辞がリリース系スクリプト間で食い違わない。
    expect(releaseScript).toContain(
      'standaloneArchiveName(qwenTarget, runtime)',
    );
    expect(releaseScript).toContain('nodeArchiveExtension');
    expect(releaseScript).toContain('fs.createReadStream');
    expect(releaseScript).toContain('expectedArchiveNames');
    expect(releaseScript).toContain('scripts/create-standalone-package.js');
    expect(releaseScript).toContain('--skip-checksums');
    expect(releaseScript).toContain('writeSha256Sums(outDir)');
    expect(releaseScript).toContain('--include-opentui-preview');

    const hostedInstallScript = readScript(
      'scripts/build-hosted-installation-assets.js',
    );
    expect(hostedInstallScript).toContain('Copyright 2026 Qwen Team');
    expect(hostedInstallScript).toContain('buildHostedInstallationAssets');
    expect(hostedInstallScript).toContain('HOSTED_INSTALLATION_ASSETS');
    expect(hostedInstallScript).toContain(
      "output: 'install-qwen-standalone.sh'",
    );
    expect(hostedInstallScript).toContain(
      "output: 'install-qwen-standalone.bat'",
    );
    expect(hostedInstallScript).toContain(
      "output: 'install-qwen-standalone.ps1'",
    );
    expect(hostedInstallScript).not.toContain("output: 'install'");

    const releaseVerifyScript = readScript(
      'scripts/verify-installation-release.js',
    );
    expect(releaseVerifyScript).toContain('Copyright 2026 Qwen Team');
    expect(releaseVerifyScript).toContain('verifyReleaseDirectory');
    expect(releaseVerifyScript).toContain('verifyReleaseBaseUrl');
    expect(releaseVerifyScript).toContain('EXPECTED_RELEASE_ASSET_NAMES');
    expect(releaseVerifyScript).toContain('EXPECTED_STANDALONE_ARCHIVE_NAMES');
    expect(releaseVerifyScript).toContain('import { RELEASE_TARGETS }');
    expect(releaseVerifyScript).toContain(
      'standaloneArchiveNamesFromReleaseTargets',
    );
    expect(releaseVerifyScript).not.toContain("'qwen-code-win-x64.zip'");
    expect(releaseVerifyScript).not.toContain('INSTALLATION_ASSET_NAMES');
    expect(releaseVerifyScript).not.toContain('assertInstallAliasMatches');
  });

  it('allowlists every npm-published dist entry for standalone packaging', () => {
    // Regression gate for PR #12067 review: prepare-package.js's npm `files`
    // list and create-standalone-package.js's allowlists must not drift
    // apart — an entry missing from both DIST_ALLOWED_ENTRIES (or its
    // patterns) and DIST_NPM_PACKAGE_ONLY_ENTRIES aborts the release build
    // with "Unexpected dist asset" at archive time, and an asset that must
    // ship inside the archive (the sandbox workers) must land in
    // DIST_ALLOWED_ENTRIES specifically, not the npm-only skip list.
    //
    // 日本語
    // PR #12067 のレビューで入った回帰ガード: prepare-package.js の npm `files` リストと
    // create-standalone-package.js の許可リストがずれてはいけない。
    // DIST_ALLOWED_ENTRIES（とそのパターン）にも DIST_NPM_PACKAGE_ONLY_ENTRIES にも無いエントリがあると、
    // アーカイブ作成時に "Unexpected dist asset" でリリースビルドが止まる。また、アーカイブに
    // 必ず同梱すべき資産（サンドボックスのワーカー）は npm 専用のスキップリストではなく
    // DIST_ALLOWED_ENTRIES 側に入っていなければならない。
    const prepareScript = readScript('scripts/prepare-package.js');
    const packageScript = readScript('scripts/create-standalone-package.js');
    const filesBlock = /files:\s*\[([\s\S]*?)\]/.exec(prepareScript);
    expect(filesBlock).not.toBeNull();
    const entries = [...filesBlock[1].matchAll(/'([^']+)'/g)].map(
      (match) => match[1],
    );
    expect(entries.length).toBeGreaterThan(0);
    const allowedBlock =
      /DIST_ALLOWED_ENTRIES = new Set\(\[([\s\S]*?)\]\)/.exec(packageScript);
    const npmOnlyBlock =
      /DIST_NPM_PACKAGE_ONLY_ENTRIES = new Set\(\[([\s\S]*?)\]\)/.exec(
        packageScript,
      );
    expect(allowedBlock).not.toBeNull();
    expect(npmOnlyBlock).not.toBeNull();
    for (const entry of entries) {
      const topLevelEntry = entry.split('/')[0];
      if (topLevelEntry.includes('*')) {
        // Glob entries (today: '*.sb') are covered by
        // DIST_ALLOWED_ENTRY_PATTERNS rather than a literal name.
        //
        // 日本語
        // グロブ指定のエントリ（現状は "*.sb"）は具体名ではなく DIST_ALLOWED_ENTRY_PATTERNS で扱う。
        expect(packageScript).toContain('DIST_ALLOWED_ENTRY_PATTERNS');
        continue;
      }
      const known =
        allowedBlock[1].includes(`'${topLevelEntry}'`) ||
        npmOnlyBlock[1].includes(`'${topLevelEntry}'`);
      expect(known, `npm files entry '${entry}' unknown to packager`).toBe(
        true,
      );
    }
    // The sandbox workers are resolved from the installed bundle at
    // execution time, so they must be copied into the archive's lib/ —
    // the npm-only skip list is the wrong home for them — and they must be
    // required, so an archive that somehow lacked them fails at build time
    // rather than at first sandbox launch.
    //
    // 日本語
    // サンドボックスのワーカーは実行時にインストール済みバンドルから解決されるので、アーカイブの
    // lib/ にコピーされていなければならない（npm 専用スキップリストに置くのは誤り）。さらに
    // 必須（DIST_REQUIRED_PATHS）にしておくことで、万一欠けたアーカイブは初回のサンドボックス起動時
    // ではなくビルド時に失敗する。
    const requiredBlock = /DIST_REQUIRED_PATHS = \[([\s\S]*?)\]/.exec(
      packageScript,
    );
    expect(requiredBlock).not.toBeNull();
    for (const asset of [
      'sandboxBwrapRelay.js',
      'sandboxLandlockRelay.js',
      'sandboxFileWorker.js',
    ]) {
      expect(allowedBlock[1]).toContain(`'${asset}'`);
      expect(npmOnlyBlock[1]).not.toContain(`'${asset}'`);
      expect(requiredBlock[1]).toContain(`'${asset}'`);
    }
    expect(allowedBlock[1]).toContain("'generated-ui'");
    expect(npmOnlyBlock[1]).not.toContain("'generated-ui'");
    for (const asset of [
      'main.js',
      'app.html',
      'skills/generated-ui/SKILL.md',
      'THIRD_PARTY_NOTICES.txt',
    ]) {
      expect(requiredBlock[1]).toContain(`'generated-ui/${asset}'`);
    }
  });

  // 【補足】スクリプトを実際に node で --help 付き起動し、import 時に副作用で処理が走らない
  // （isMainModule() のときだけ本処理を実行する）ことと、ヘルプが出力されることを確認する。
  it('loads the standalone release packaging helper', () => {
    const releaseScript = readScript('scripts/build-standalone-release.js');
    expect(releaseScript).toMatch(
      /let pnpmLockedKeys;[\s\S]*if \(isMainModule\(\)\)/,
    );

    const output = execFileSync(
      process.execPath,
      ['scripts/build-standalone-release.js', '--help'],
      { encoding: 'utf8' },
    );

    expect(output).toContain('package:standalone:release');
    expect(output).toContain('--node-version VERSION');
  });

  it('loads the hosted installation release helpers', () => {
    const hostedOutput = execFileSync(
      process.execPath,
      ['scripts/build-hosted-installation-assets.js', '--help'],
      { encoding: 'utf8' },
    );
    const verifierOutput = execFileSync(
      process.execPath,
      ['scripts/verify-installation-release.js', '--help'],
      { encoding: 'utf8' },
    );

    expect(hostedOutput).toContain('package:hosted-installation');
    expect(hostedOutput).toContain('--out-dir PATH');
    expect(verifierOutput).toContain('verify:installation-release');
    expect(verifierOutput).toContain('--dir PATH');
    expect(verifierOutput).toContain('--base-url URL');
  });

  // 【補足】verify-installation-release.js の CLI 引数エラー（未知オプション、値なし、
  // --dir と --base-url の同時指定）が正しいメッセージで失敗することを、子プロセス実行で確認する。
  it('rejects invalid installation release verification CLI arguments', () => {
    const expectFail = (args, expectedOutput) => {
      let caughtError;
      try {
        execFileSync(process.execPath, args, {
          encoding: 'utf8',
          stdio: 'pipe',
        });
      } catch (error) {
        caughtError = error;
      }

      expect(caughtError).toBeTruthy();
      expect(
        [
          caughtError?.message,
          caughtError?.stdout?.toString(),
          caughtError?.stderr?.toString(),
        ].join('\n'),
      ).toMatch(expectedOutput);
    };

    expectFail(
      ['scripts/verify-installation-release.js', '--unknown'],
      /Unknown option: --unknown/,
    );
    expectFail(
      ['scripts/verify-installation-release.js', '--dir'],
      /--dir requires a value/,
    );
    expectFail(
      [
        'scripts/verify-installation-release.js',
        '--dir',
        '/tmp',
        '--base-url',
        'https://example.com/r/',
      ],
      /Pass --dir or --base-url, not both/,
    );
    expectFail(
      [
        'scripts/verify-installation-release.js',
        '--dir=/tmp',
        '--base-url=https://example.com/r/',
      ],
      /Pass --dir or --base-url, not both/,
    );
    expectFail(
      ['scripts/verify-installation-release.js', '--unknown=foo'],
      /Unknown option: --unknown/,
    );
  });

  // 【補足】nodejs.org が配布する SHASUMS256.txt の形式を解析できることを確認する。
  it('parses Node.js SHASUMS entries', async () => {
    const { parseChecksums } = await import(standaloneReleaseScriptUrl);

    const checksums = parseChecksums(
      [
        'a'.repeat(64) + '  node-v22.0.0-linux-x64.tar.xz',
        'b'.repeat(64) + ' *node-v22.0.0-win-x64.zip',
        '',
      ].join('\n'),
    );

    expect(checksums.get('node-v22.0.0-linux-x64.tar.xz')).toBe('a'.repeat(64));
    expect(checksums.get('node-v22.0.0-win-x64.zip')).toBe('b'.repeat(64));
  });

  // 【補足】downloadWithRetry() のリトライを検証する。fetchImpl / sleepImpl を引数で差し替えられる
  // 設計（依存性注入）なので、vi.fn() のモックで「1 回目失敗→2 回目成功」を再現し、実際には
  // 待たずに待機時間（5 秒）だけを検証できる。console.warn も spy で黙らせて内容を確認する。
  it('retries a failed standalone runtime download', async () => {
    const { downloadWithRetry } = await import(standaloneReleaseScriptUrl);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-download-retry-'));
    const destination = path.join(tmpDir, 'node-v22.0.0-linux-x64.tar.xz');
    const sleepImpl = vi.fn(async () => {});
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('fetch failed'), {
          cause: new Error('socket hang up'),
        }),
      )
      .mockResolvedValueOnce(new Response('runtime-bytes'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await downloadWithRetry(
        'https://nodejs.org/dist/v22.0.0/node-v22.0.0-linux-x64.tar.xz',
        destination,
        { fetchImpl, sleepImpl },
      );

      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(sleepImpl).toHaveBeenCalledTimes(1);
      expect(sleepImpl).toHaveBeenCalledWith(5_000);
      expect(fetchImpl.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
      // A real undici failure reads only "fetch failed"; the retry warning
      // has to surface error.cause or the log carries no actionable detail.
      //
      // 日本語
      // 実際の undici（Node 組み込み fetch の実装）の失敗は "fetch failed" としか出ない。リトライ時の
      // 警告で error.cause（本当の原因）を表示しないと、ログから原因を追えない。
      expect(warnSpy.mock.calls[0][0]).toContain('socket hang up');
      expect(readFileSync(destination, 'utf8')).toBe('runtime-bytes');
    } finally {
      warnSpy.mockRestore();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 【補足】最大 5 回まで試行し、待機時間が 5s→10s→20s→40s と倍々に伸びる
  // 指数バックオフ（exponential backoff）であることを確認する。
  it('keeps retrying a transient download until a later attempt succeeds', async () => {
    const { downloadWithRetry } = await import(standaloneReleaseScriptUrl);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-download-retry-'));
    const destination = path.join(tmpDir, 'node-v22.0.0-linux-x64.tar.xz');
    const sleepImpl = vi.fn(async () => {});
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockResolvedValueOnce(new Response('runtime-bytes'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await downloadWithRetry(
        'https://nodejs.org/dist/v22.0.0/node-v22.0.0-linux-x64.tar.xz',
        destination,
        { fetchImpl, sleepImpl },
      );

      // A fourth transient failure must still leave one attempt, and a
      // success on the final attempt must still write the destination.
      //
      // 日本語
      // 4 回目の一時的失敗の後でも試行が 1 回残っていなければならず、最後の試行で成功した場合も
      // 保存先ファイルにきちんと書き込まれなければならない。
      expect(fetchImpl).toHaveBeenCalledTimes(5);
      expect(sleepImpl.mock.calls.map(([ms]) => ms)).toEqual([
        5_000, 10_000, 20_000, 40_000,
      ]);
      expect(readFileSync(destination, 'utf8')).toBe('runtime-bytes');
    } finally {
      warnSpy.mockRestore();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 【補足】ダウンロード自体は成功しても verify（検証コールバック）が失敗したら再ダウンロードする。
  it('re-downloads a runtime archive that fails verification', async () => {
    const { downloadWithRetry } = await import(standaloneReleaseScriptUrl);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-download-retry-'));
    const destination = path.join(tmpDir, 'node-v22.0.0-linux-x64.tar.xz');
    const fetchImpl = vi.fn(async () => new Response('runtime-bytes'));
    const verify = vi
      .fn()
      .mockRejectedValueOnce(new Error('Checksum verification failed'))
      .mockResolvedValueOnce(undefined);

    try {
      await downloadWithRetry(
        'https://nodejs.org/dist/v22.0.0/node-v22.0.0-linux-x64.tar.xz',
        destination,
        { fetchImpl, verify, sleepImpl: async () => {} },
      );

      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(verify).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 【補足】HTTP 500 が続く場合、5 回試行した後で "Failed to download" として失敗する。
  it('fails the download after the final attempt', async () => {
    const { downloadWithRetry } = await import(standaloneReleaseScriptUrl);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-download-retry-'));
    const destination = path.join(tmpDir, 'node-v22.0.0-linux-x64.tar.xz');
    const sleepImpl = vi.fn(async () => {});
    const fetchImpl = vi.fn(
      async () =>
        new Response('boom', {
          status: 500,
          statusText: 'Internal Server Error',
        }),
    );

    try {
      await expect(
        downloadWithRetry(
          'https://nodejs.org/dist/v22.0.0/node-v22.0.0-linux-x64.tar.xz',
          destination,
          { fetchImpl, sleepImpl },
        ),
      ).rejects.toThrow(/Failed to download/);
      expect(fetchImpl).toHaveBeenCalledTimes(5);
      expect(sleepImpl.mock.calls.map(([ms]) => ms)).toEqual([
        5_000, 10_000, 20_000, 40_000,
      ]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 【補足】プロキシの中間ページ（HTML）などが返り、SHASUMS256.txt に必要なアーカイブが
  // 載っていない場合は、壊れた応答とみなして再取得することを確認する。
  it('re-downloads a checksum list that omits the runtime archives', async () => {
    const { downloadRuntimeChecksums } = await import(
      standaloneReleaseScriptUrl
    );
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-download-retry-'));
    const checksumsPath = path.join(tmpDir, 'node-SHASUMS256.txt');
    const shasumsUrl = 'https://nodejs.org/dist/v22.0.0/SHASUMS256.txt';
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('<html>gateway interstitial</html>'))
      .mockResolvedValueOnce(
        new Response(`${'a'.repeat(64)}  node-v22.0.0-linux-x64.tar.xz\n`),
      );

    try {
      const checksums = await downloadRuntimeChecksums({
        runtime: 'node',
        distUrl: 'https://nodejs.org/dist/v22.0.0',
        checksumsPath,
        expectedArchives: ['node-v22.0.0-linux-x64.tar.xz'],
        fetchImpl,
        sleepImpl: async () => {},
      });

      expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
        shasumsUrl,
        shasumsUrl,
      ]);
      expect(checksums.get('node-v22.0.0-linux-x64.tar.xz')).toBe(
        'a'.repeat(64),
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 【補足】it.each は同じテストをパラメータを変えて複数回実行する（JUnit の @ParameterizedTest 相当）。
  // Node.js と Bun それぞれで、チェックサム一覧に無いアーカイブを全部まとめてエラー表示することを確認。
  it.each([
    {
      runtime: 'node',
      label: 'Node.js',
      distUrl: 'https://nodejs.org/dist/v22.0.0',
      listedArchive: 'node-v22.0.0-mac-arm64.tar.gz',
      missingArchives: [
        'node-v22.0.0-linux-x64.tar.xz',
        'node-v22.0.0-win-x64.zip',
      ],
    },
    {
      runtime: 'bun',
      label: 'Bun',
      distUrl: 'https://github.com/oven-sh/bun/releases/download/bun-v1.3.14',
      listedArchive: 'bun-darwin-aarch64.zip',
      missingArchives: ['bun-linux-aarch64.zip', 'bun-linux-x64.zip'],
    },
  ])(
    'reports every missing archive under the $label display label',
    async ({ runtime, label, distUrl, listedArchive, missingArchives }) => {
      const { downloadRuntimeChecksums } = await import(
        standaloneReleaseScriptUrl
      );
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-download-retry-'));
      const checksumsPath = path.join(tmpDir, `${runtime}-SHASUMS256.txt`);
      const fetchImpl = vi.fn(
        async () => new Response(`${'a'.repeat(64)}  ${listedArchive}\n`),
      );

      try {
        await expect(
          downloadRuntimeChecksums({
            runtime,
            distUrl,
            checksumsPath,
            expectedArchives: missingArchives,
            fetchImpl,
            sleepImpl: async () => {},
          }),
        ).rejects.toThrow(
          `ERROR: ${label} SHASUMS256.txt does not list ${missingArchives.join(', ')}`,
        );
        expect(fetchImpl).toHaveBeenCalledTimes(5);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】downloadRuntimeArchive() が毎回の試行後に SHA-256 を照合し、途中で切れた
  // （truncated）ダウンロードを受け入れずに取り直すことを確認する。
  it('verifies the runtime archive checksum after every download attempt', async () => {
    const { downloadRuntimeArchive } = await import(standaloneReleaseScriptUrl);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-download-retry-'));
    const archivePath = path.join(tmpDir, 'node-v22.0.0-linux-x64.tar.xz');
    const archiveBytes = 'runtime-bytes';
    const checksums = new Map([
      [
        'node-v22.0.0-linux-x64.tar.xz',
        crypto.createHash('sha256').update(archiveBytes).digest('hex'),
      ],
    ]);
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('truncated-bytes'))
      .mockResolvedValueOnce(new Response(archiveBytes));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await downloadRuntimeArchive({
        archiveUrl:
          'https://nodejs.org/dist/v22.0.0/node-v22.0.0-linux-x64.tar.xz',
        archivePath,
        archiveName: 'node-v22.0.0-linux-x64.tar.xz',
        checksums,
        label: 'Node.js',
        fetchImpl,
        sleepImpl: async () => {},
      });

      // The truncated first download fails the checksum verify, so the retry
      // re-fetches: dropping the verify wiring would accept the corrupt
      // bytes after a single fetch and leave them on disk.
      //
      // 日本語
      // 途中で切れた 1 回目のダウンロードはチェックサム検証に失敗するので、リトライで取り直す。
      // 検証の配線が外れると、壊れたバイト列を 1 回の取得で受け入れてディスクに残してしまう。
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(warnSpy.mock.calls[0][0]).toContain(
        'Checksum verification failed for node-v22.0.0-linux-x64.tar.xz',
      );
      expect(readFileSync(archivePath, 'utf8')).toBe(archiveBytes);
    } finally {
      warnSpy.mockRestore();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('derives the runtime archive name per flavor', async () => {
    const { runtimeArchiveName } = await import(standaloneReleaseScriptUrl);
    const target = {
      nodeTarget: 'linux-x64',
      nodeArchiveExtension: 'tar.xz',
      bunAsset: 'bun-linux-x64',
    };

    expect(
      runtimeArchiveName({ ...target, runtime: 'node', nodeVersion: '22.0.0' }),
    ).toBe('node-v22.0.0-linux-x64.tar.xz');
    expect(
      runtimeArchiveName({ ...target, runtime: 'bun', nodeVersion: '22.0.0' }),
    ).toBe('bun-linux-x64.zip');
  });

  // 【補足】ヘルパー単体のテストだけでは「本番の処理が本当にそのヘルパーを呼んでいるか」は
  // 分からない。そこでリリーススクリプトのソースを正規化して、呼び出し箇所とリトライ定数を固定する。
  it('routes every standalone runtime download through the retry wrapper', () => {
    const releaseScript = readScript('scripts/build-standalone-release.js');
    // Pin the wiring, not its spelling: strip comments and collapse
    // whitespace so a reflow or an added comment cannot turn a source-text
    // pin red while the wiring is intact. The archive leg's verify wiring is
    // pinned behaviourally by the downloadRuntimeArchive test above.
    //
    // 日本語
    // 書き方ではなく配線（どの関数がどこから呼ばれるか）を固定する: コメントを除去し空白をまとめるので、
    // 改行位置の変更やコメント追加では赤くならない。アーカイブ取得側の検証配線は、上の
    // downloadRuntimeArchive のテストで振る舞いとして固定済み。
    const normalised = releaseScript
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '')
      .replace(/\s+/g, ' ');

    // The helpers' own tests stay green even when the release path stops
    // calling them, so pin the call sites and the retry constants by source.
    // Every needle avoids `//` and newlines, so all can match against
    // `normalised`; that transform truncates string literals containing
    // `//`, so a URL-bearing needle here would silently never match.
    //
    // 日本語
    // ヘルパー自身のテストは、リリース処理がそれを呼ばなくなっても緑のままなので、呼び出し箇所と
    // リトライ定数をソースで固定する。検索文字列はどれも `//` や改行を含まないので `normalised` に
    // 対して照合できる。この変換は `//` を含む文字列リテラルを途中で切ってしまうため、URL を含む
    // 検索文字列を使うと黙って一致しなくなる点に注意。
    expect(normalised.match(/await downloadWithRetry\(/g)).toHaveLength(2);
    expect(normalised.match(/await downloadFile\(/g)).toHaveLength(1);
    // The archive leg: packageTarget must route through the verifying helper
    // with the shared checksum map and label: dropping the call or either
    // argument leaves the helper exercised but the release path unverified.
    //
    // 日本語
    // アーカイブ取得側: packageTarget は共有チェックサム Map とラベルを渡して検証付きヘルパーを
    // 経由しなければならない。呼び出しや引数のどちらかが抜けると、ヘルパーはテストされていても
    // リリース処理は未検証のままになる。
    expect(normalised.match(/await downloadRuntimeArchive\(/g)).toHaveLength(1);
    expect(normalised).toMatch(
      /await downloadRuntimeArchive\(\{[^;]*checksums,[^;]*label: runtimeLabel\(runtime\)/,
    );
    // The checksum leg: emptying this derivation (expectedArchives: [])
    // leaves the whole suite green while a truncated SHASUMS256.txt is
    // accepted instead of re-downloaded.
    //
    // 日本語
    // チェックサム一覧側: この導出を空にする（expectedArchives: []）と、テストは全部緑のまま
    // 途中で切れた SHASUMS256.txt が再取得されずに受け入れられてしまう。
    expect(normalised).toMatch(
      /downloadRuntimeChecksums\(\{[^;]*expectedArchives: RELEASE_TARGETS\.map/,
    );
    expect(normalised).toContain('const MAX_DOWNLOAD_ATTEMPTS = 5;');
    expect(normalised).toContain('const INITIAL_DOWNLOAD_BACKOFF_MS = 5_000;');
    expect(normalised).toContain('const DOWNLOAD_TIMEOUT_MS = 120_000;');
    expect(normalised).toContain('AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)');
  });

  // 【補足】クリップボード用ネイティブモジュール（@teddyzhu/clipboard）の全プラットフォーム版が
  // ロックされたバージョンで同梱対象になっていることを確認する。
  it('stages the locked clipboard packages for every release target', async () => {
    const { readClipboardPackageSpecs } = await import(
      standaloneReleaseScriptUrl
    );

    expect(readClipboardPackageSpecs()).toEqual([
      '@teddyzhu/clipboard@0.0.5',
      '@teddyzhu/clipboard-darwin-arm64@0.0.5',
      '@teddyzhu/clipboard-darwin-x64@0.0.5',
      '@teddyzhu/clipboard-linux-arm64-gnu@0.0.5',
      '@teddyzhu/clipboard-linux-x64-gnu@0.0.5',
      '@teddyzhu/clipboard-win32-x64-msvc@0.0.5',
    ]);
  });

  it('stages the locked node-pty packages declared in the root manifest', async () => {
    const { readNodePtyPackageSpecs } = await import(
      standaloneReleaseScriptUrl
    );

    // The list tracks the root package.json optionalDependencies, so a newly
    // pinned platform package is staged automatically.
    //
    // 日本語
    // このリストはルートの package.json の optionalDependencies に追従するので、新しく固定された
    // プラットフォーム用パッケージは自動的に同梱対象になる。
    expect(readNodePtyPackageSpecs()).toEqual([
      '@lydell/node-pty@1.2.0-beta.10',
      '@lydell/node-pty-darwin-arm64@1.2.0-beta.10',
      '@lydell/node-pty-darwin-x64@1.2.0-beta.10',
      '@lydell/node-pty-linux-arm64@1.2.0-beta.10',
      '@lydell/node-pty-linux-x64@1.2.0-beta.10',
      '@lydell/node-pty-win32-arm64@1.2.0-beta.10',
      '@lydell/node-pty-win32-x64@1.2.0-beta.10',
    ]);
  });

  it('maps every release target to its clipboard native package', async () => {
    const { TARGET_CLIPBOARD_PACKAGE } = await import(
      standalonePackageScriptUrl
    );

    expect([...TARGET_CLIPBOARD_PACKAGE]).toEqual([
      ['darwin-arm64', '@teddyzhu/clipboard-darwin-arm64'],
      ['darwin-x64', '@teddyzhu/clipboard-darwin-x64'],
      ['linux-arm64', '@teddyzhu/clipboard-linux-arm64-gnu'],
      ['linux-x64', '@teddyzhu/clipboard-linux-x64-gnu'],
      ['win-x64', '@teddyzhu/clipboard-win32-x64-msvc'],
    ]);
  });

  it('maps every release target to a pinned node-pty prebuild package', async () => {
    const { readNodePtyPackageSpecs } = await import(
      standaloneReleaseScriptUrl
    );
    const { TARGETS, TARGET_PREBUILD_DIR } = await import(
      standalonePackageScriptUrl
    );

    // Derive the expectation from the pins so the version list stays
    // single-sourced. One-directional on purpose: @lydell/node-pty-win32-arm64
    // is pinned while no target maps to it. The prebuild dir name is not the
    // target name on Windows ('win-x64' -> 'win32-x64'), so the lookup has to
    // go through the map instead of comparing targets to package suffixes.
    // Drive the loop from TARGETS rather than from the map being validated: a
    // target with no map entry would otherwise never be visited, deleting a
    // whole entry would merely remove an iteration, and an emptied map would
    // pass vacuously.
    //
    // 日本語
    // 期待値は固定バージョンから導出し、バージョン一覧を一箇所で管理する。チェックは意図的に一方向:
    // @lydell/node-pty-win32-arm64 は固定されているが、対応するターゲットは無い。Windows では
    // prebuild のディレクトリ名がターゲット名と異なる（win-x64 -> win32-x64）ので、ターゲット名と
    // パッケージ接尾辞を直接比べず、必ずマップを介して引く。
    // ループは検証対象のマップではなく TARGETS から回す: そうしないと、マップに無いターゲットは
    // 一度も検査されず、エントリ丸ごとの削除は単に反復が 1 回減るだけになり、マップを空にすると
    // 何も検査せずに合格してしまう。
    const specs = readNodePtyPackageSpecs();
    for (const target of TARGETS.keys()) {
      const dir = TARGET_PREBUILD_DIR.get(target);
      expect(
        dir,
        `${target} has no node-pty prebuild dir mapping`,
      ).toBeDefined();
      expect(
        specs.some((spec) => spec.startsWith(`@lydell/node-pty-${dir}@`)),
        `${target} maps to @lydell/node-pty-${dir}, which no manifest pins`,
      ).toBe(true);
    }
  });

  // 【補足】assertStandaloneOutput() は SHA256SUMS に全ターゲット分のアーカイブがちょうど揃って
  // いるかを確認する。余分な行（Extra）があれば失敗することを検証する。
  it('validates standalone release checksum output', async () => {
    const { assertStandaloneOutput, RELEASE_TARGETS } = await import(
      standaloneReleaseScriptUrl
    );
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-release-test-'));

    try {
      const lines = RELEASE_TARGETS.map(({ qwenTarget }) => {
        const extension = qwenTarget === 'win-x64' ? 'zip' : 'tar.gz';
        return `${'a'.repeat(64)}  qwen-code-${qwenTarget}.${extension}`;
      });
      writeFileSync(path.join(tmpDir, 'SHA256SUMS'), `${lines.join('\n')}\n`);

      expect(() => assertStandaloneOutput(tmpDir)).not.toThrow();

      writeFileSync(
        path.join(tmpDir, 'SHA256SUMS'),
        `${lines.join('\n')}\n${'b'.repeat(64)}  qwen-code-extra.tar.gz\n`,
      );
      expect(() => assertStandaloneOutput(tmpDir)).toThrow(/Extra/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 【補足】opentui-preview（Bun ランタイム版の試験的フレーバー）のアーカイブは、
  // runtime に ['node', 'bun'] を指定した二系統ビルドのときだけ許可される。
  it('accepts opentui-preview archives only for a dual-flavor build', async () => {
    const { assertStandaloneOutput, RELEASE_TARGETS } = await import(
      standaloneReleaseScriptUrl
    );
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-release-test-'));

    try {
      const lines = RELEASE_TARGETS.flatMap(({ qwenTarget }) => {
        const extension = qwenTarget === 'win-x64' ? 'zip' : 'tar.gz';
        return [
          `${'a'.repeat(64)}  qwen-code-${qwenTarget}.${extension}`,
          `${'b'.repeat(64)}  qwen-code-${qwenTarget}-opentui-preview.${extension}`,
        ];
      });
      writeFileSync(path.join(tmpDir, 'SHA256SUMS'), `${lines.join('\n')}\n`);

      expect(() =>
        assertStandaloneOutput(tmpDir, ['node', 'bun']),
      ).not.toThrow();
      expect(() => assertStandaloneOutput(tmpDir)).toThrow(/Extra/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 【補足】sh / bat / ps1 の各インストーラーが --version 引数と QWEN_INSTALL_VERSION 環境変数で
  // バージョンを指定できること、ps1 がダウンロード後にチェックサム検証することを確認する。
  it('installer scripts honor --version for hosted entrypoints', () => {
    const installShellSource = readScript(
      'scripts/installation/install-qwen-standalone.sh',
    );
    expect(installShellSource).toContain(
      'VERSION="${QWEN_INSTALL_VERSION:-latest}"',
    );
    expect(installShellSource).toContain('--version)');
    expect(installShellSource).toContain('--version requires a value');

    const installBatchSource = readScript(
      'scripts/installation/install-qwen-standalone.bat',
    );
    expect(installBatchSource).toContain('set "VERSION=latest"');
    expect(installBatchSource).toContain(
      'if defined QWEN_INSTALL_VERSION set "VERSION=!QWEN_INSTALL_VERSION!"',
    );
    expect(installBatchSource).toContain('!ARG_KEY!"=="--version"');
    expect(installBatchSource).toContain('--version requires a value');

    const installPowerShellSource = readScript(
      'scripts/installation/install-qwen-standalone.ps1',
    );
    expect(installPowerShellSource).toContain('install-qwen-standalone.bat');
    expect(installPowerShellSource).toContain('Invoke-WebRequest');
    expect(installPowerShellSource).toContain('Download-File');
    expect(installPowerShellSource).toContain(
      'curl.exe --connect-timeout 15 --max-time 300 --retry 2 -sSfLo',
    );
    expect(installPowerShellSource).toContain('-TimeoutSec 300');
    expect(installPowerShellSource).toContain(
      "$global:ProgressPreference = 'SilentlyContinue'",
    );
    expect(installPowerShellSource).toContain('QWEN_INSTALL_VERSION');
    expect(installPowerShellSource).toContain('--version vX.Y.Z');
    expect(installPowerShellSource).toContain('SHA256SUMS');
    expect(installPowerShellSource).toContain('Get-FileHash');
    expect(installPowerShellSource).toContain('Checksum mismatch');
    expect(installPowerShellSource).toContain('@args');
  });

  // 【補足】PowerShell 版の入口スクリプトが、インストール後に「今開いているシェル」の PATH も
  // 更新すること（新しいターミナルを開かなくても qwen が使える）を確認する。
  it('PowerShell hosted entrypoint refreshes the current Windows shell', () => {
    const installPowerShellSource = readScript(
      'scripts/installation/install-qwen-standalone.ps1',
    );
    const installBatchSource = readScript(
      'scripts/installation/install-qwen-standalone.bat',
    );

    expect(installPowerShellSource).toContain('Update-CurrentSessionPath');
    expect(installPowerShellSource).toContain('Install-CurrentCmdPathShim');
    expect(installPowerShellSource).toContain('Save-CurrentCmdPathShim');
    expect(installPowerShellSource).toContain('current-cmd-shim.txt');
    expect(installPowerShellSource).toContain('Test-WritableDirectory');
    expect(installPowerShellSource).toContain('Qwen Code current-session shim');
    expect(installPowerShellSource).toContain(
      'TEMP environment variable is not set',
    );
    expect(installPowerShellSource).toMatch(
      /function Get-QwenInstallBinDir \{[\s\S]*QWEN_INSTALL_BIN_DIR[\s\S]*return Join-Path \(Get-QwenInstallBase\) 'bin'[\s\S]*\}/,
    );
    expect(installPowerShellSource).toContain(
      'Test-SystemManagedPathDirectory',
    );
    expect(installPowerShellSource).not.toContain(
      "$preferredDirectories += Join-Path $env:LOCALAPPDATA 'Microsoft\\WindowsApps'",
    );
    expect(installPowerShellSource).toContain('QWEN_NO_MODIFY_PATH');
    expect(installPowerShellSource).not.toContain('doskey.exe');

    expect(installBatchSource).toContain('QWEN_INSTALLER_PARENT_POWERSHELL');
    expect(installBatchSource).toContain(
      'Final PATH refresh is handled by the PowerShell entrypoint.',
    );
  });

  // 【補足】QWEN_NO_MODIFY_PATH=1 でない限り、インストール先 bin を User（または Machine）の
  // PATH 環境変数に永続的に書き込むことを確認する。
  it('persists the Windows install bin unless PATH updates are disabled', () => {
    const script = readScript(
      'scripts/installation/install-qwen-standalone.bat',
    );
    const maybeUpdatePath = readBatchRoutine(script, 'MaybeUpdatePath');

    expect(script).toContain(
      'if not "!EXTRA_BIN!"=="" if /i not "!NO_MODIFY_PATH!"=="1" (',
    );
    expect(script).toContain(
      'call :PrintFinalInstructions "!INSTALL_BIN_DIR!" "!INSTALL_DIR!" "standalone"',
    );
    expect(script).toContain('call :MaybeUpdatePath "!EXTRA_BIN!"');
    expect(maybeUpdatePath).toContain('set "QWEN_PATH_SCOPE=!PATH_SCOPE!"');
    expect(maybeUpdatePath).toContain(
      "$target = if ($scope -ieq 'machine') { 'Machine' } else { 'User' }",
    );
    expect(maybeUpdatePath).toContain(
      "[Environment]::SetEnvironmentVariable('Path', $newPath, $target)",
    );
  });

  // 【補足】buildHostedInstallationAssets() が 5 つのインストーラー資産をコピーし（.bat は CRLF に
  // 正規化）、SHA256SUMS を生成すること、.sh に実行権限があること、改ざんを検知できることを確認する。
  it('stages hosted installation assets with checksums', async () => {
    const {
      HOSTED_INSTALLATION_ASSET_NAMES,
      HOSTED_INSTALLATION_ASSETS,
      assertHostedInstallationAssetChecksums,
      buildHostedInstallationAssets,
    } = await import(hostedInstallationScriptUrl);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-hosted-install-'));

    try {
      await buildHostedInstallationAssets(tmpDir);

      const installSh = path.join(tmpDir, 'install-qwen-standalone.sh');
      const installBat = path.join(tmpDir, 'install-qwen-standalone.bat');
      const installPs1 = path.join(tmpDir, 'install-qwen-standalone.ps1');
      const uninstallSh = path.join(tmpDir, 'uninstall-qwen-standalone.sh');
      const uninstallPs1 = path.join(tmpDir, 'uninstall-qwen-standalone.ps1');
      const checksums = readScript(path.join(tmpDir, 'SHA256SUMS'));
      const checksumLines = checksums.trim().split('\n');

      expect(HOSTED_INSTALLATION_ASSET_NAMES).toEqual([
        'install-qwen-standalone.sh',
        'install-qwen-standalone.bat',
        'install-qwen-standalone.ps1',
        'uninstall-qwen-standalone.sh',
        'uninstall-qwen-standalone.ps1',
      ]);
      expect(HOSTED_INSTALLATION_ASSETS.map(({ output }) => output)).toEqual(
        HOSTED_INSTALLATION_ASSET_NAMES,
      );
      expect(readScript(installSh)).toBe(
        readScript('scripts/installation/install-qwen-standalone.sh'),
      );
      expect(readScript(installBat)).toBe(
        readScript('scripts/installation/install-qwen-standalone.bat').replace(
          /\r?\n/g,
          '\r\n',
        ),
      );
      expect(readScript(installPs1)).toBe(
        readScript('scripts/installation/install-qwen-standalone.ps1'),
      );
      expect(readScript(uninstallSh)).toBe(
        readScript('scripts/installation/uninstall-qwen-standalone.sh'),
      );
      expect(readScript(uninstallPs1)).toBe(
        readScript('scripts/installation/uninstall-qwen-standalone.ps1'),
      );
      expect(existsSync(path.join(tmpDir, 'install'))).toBe(false);
      expect(checksumLines.map((line) => line.split('  ')[1])).toEqual([
        'install-qwen-standalone.bat',
        'install-qwen-standalone.ps1',
        'install-qwen-standalone.sh',
        'uninstall-qwen-standalone.ps1',
        'uninstall-qwen-standalone.sh',
      ]);
      expect(checksums).toMatch(
        /^[0-9a-f]{64} {2}install-qwen-standalone\.sh$/m,
      );
      expect(checksums).toMatch(
        /^[0-9a-f]{64} {2}install-qwen-standalone\.bat$/m,
      );
      expect(checksums).toMatch(
        /^[0-9a-f]{64} {2}install-qwen-standalone\.ps1$/m,
      );
      expect(checksums).toMatch(
        /^[0-9a-f]{64} {2}uninstall-qwen-standalone\.sh$/m,
      );
      expect(checksums).toMatch(
        /^[0-9a-f]{64} {2}uninstall-qwen-standalone\.ps1$/m,
      );
      if (process.platform !== 'win32') {
        expect(lstatSync(installSh).mode & 0o111).not.toBe(0);
        expect(lstatSync(uninstallSh).mode & 0o111).not.toBe(0);
      }

      writeFileSync(installSh, 'tampered');
      await expect(
        assertHostedInstallationAssetChecksums(tmpDir),
      ).rejects.toThrow(/Checksum mismatch for install-qwen-standalone\.sh/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 【補足】以下 4 つは、ホスティング用資産生成時の「入力ソース検査」のテスト。偽のリポジトリ
  // ルートに STUB_* の内容を置き、必須パターン欠如や禁止パターン（バージョン固定）を検出できるか確認する。
  it('rejects hosted installer sources without pinned hosted behavior', async () => {
    const { buildHostedInstallationAssets } = await import(
      hostedInstallationScriptUrl
    );
    const tmpRoot = mkdtempSync(path.join(tmpdir(), 'qwen-hosted-root-'));
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-hosted-install-'));
    const sourceDir = path.join(tmpRoot, 'scripts', 'installation');

    try {
      mkdirSync(sourceDir, { recursive: true });
      writeFileSync(
        path.join(sourceDir, 'install-qwen-standalone.sh'),
        '#!/usr/bin/env bash\n' +
          'VERSION="${QWEN_INSTALL_VERSION:-stable}"\n' +
          'case "$1" in --version) shift; VERSION="$1" ;; esac\n',
      );
      writeFileSync(
        path.join(sourceDir, 'install-qwen-standalone.bat'),
        '@echo off\r\nset "VERSION=latest"\r\n',
      );
      writeFileSync(
        path.join(sourceDir, 'install-qwen-standalone.ps1'),
        "# --version vX.Y.Z\n$env:QWEN_INSTALL_VERSION = 'latest'\n",
      );
      writeFileSync(
        path.join(sourceDir, 'uninstall-qwen-standalone.sh'),
        '#!/usr/bin/env bash\nis_qwen_standalone_install_dir() { return 0; }\n',
      );
      writeFileSync(
        path.join(sourceDir, 'uninstall-qwen-standalone.ps1'),
        'function Test-QwenStandaloneInstallDir { return $true }\n',
      );

      await expect(
        buildHostedInstallationAssets(tmpDir, { root: tmpRoot }),
      ).rejects.toThrow(
        /install-qwen-standalone\.sh default install version must be 'latest'/,
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects hosted installer sources without real version parsing', async () => {
    const { buildHostedInstallationAssets } = await import(
      hostedInstallationScriptUrl
    );
    const tmpRoot = mkdtempSync(path.join(tmpdir(), 'qwen-hosted-root-'));
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-hosted-install-'));
    const sourceDir = path.join(tmpRoot, 'scripts', 'installation');

    try {
      mkdirSync(sourceDir, { recursive: true });
      writeFileSync(
        path.join(sourceDir, 'install-qwen-standalone.sh'),
        '#!/usr/bin/env bash\n' +
          'VERSION="${QWEN_INSTALL_VERSION:-latest}"\n' +
          'echo "Usage: --version VERSION"\n',
      );
      writeFileSync(
        path.join(sourceDir, 'install-qwen-standalone.bat'),
        '@echo off\r\nset "VERSION=latest"\r\n',
      );
      writeFileSync(
        path.join(sourceDir, 'install-qwen-standalone.ps1'),
        '& $qwenInstallerPath @args\n# QWEN_INSTALL_VERSION\n',
      );
      writeFileSync(
        path.join(sourceDir, 'uninstall-qwen-standalone.sh'),
        '#!/usr/bin/env bash\nis_qwen_standalone_install_dir() { return 0; }\n',
      );
      writeFileSync(
        path.join(sourceDir, 'uninstall-qwen-standalone.ps1'),
        'function Test-QwenStandaloneInstallDir { return $true }\n',
      );

      await expect(
        buildHostedInstallationAssets(tmpDir, { root: tmpRoot }),
      ).rejects.toThrow(/install-qwen-standalone\.sh.*--version parser/);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects hosted ps1 shim with a hardcoded version pin', async () => {
    const { buildHostedInstallationAssets } = await import(
      hostedInstallationScriptUrl
    );
    const tmpRoot = mkdtempSync(path.join(tmpdir(), 'qwen-hosted-root-'));
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-hosted-install-'));
    const sourceDir = path.join(tmpRoot, 'scripts', 'installation');

    try {
      mkdirSync(sourceDir, { recursive: true });
      writeFileSync(
        path.join(sourceDir, 'install-qwen-standalone.sh'),
        STUB_SH_CONTENT,
      );
      writeFileSync(
        path.join(sourceDir, 'install-qwen-standalone.bat'),
        STUB_BAT_CONTENT,
      );
      // The ps1 shim has every required behavior pattern but also contains
      // a hardcoded $env:QWEN_INSTALL_VERSION assignment, which must be
      // rejected by the forbidden-patterns guard.
      //
      // 日本語
      // この ps1 シムは必須の振る舞いパターンをすべて含むが、$env:QWEN_INSTALL_VERSION への
      // 固定値代入も含んでいる。これは禁止パターンのガードで拒否されなければならない。
      writeFileSync(
        path.join(sourceDir, 'install-qwen-standalone.ps1'),
        '# QWEN_INSTALL_VERSION documentation\n' +
          '$env:QWEN_INSTALL_VERSION = "v0.1.0"\n' +
          '$tmp = Get-FileHash $env:TEMP\n' +
          '# SHA256SUMS\n' +
          '& $qwenInstallerPath @args\n',
      );
      writeFileSync(
        path.join(sourceDir, 'uninstall-qwen-standalone.sh'),
        STUB_UNINSTALL_SH_CONTENT,
      );
      writeFileSync(
        path.join(sourceDir, 'uninstall-qwen-standalone.ps1'),
        STUB_UNINSTALL_PS1_CONTENT,
      );

      await expect(
        buildHostedInstallationAssets(tmpDir, { root: tmpRoot }),
      ).rejects.toThrow(
        /install-qwen-standalone\.ps1 must not contain.*no hardcoded QWEN_INSTALL_VERSION assignment/,
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('allows hosted ps1 shim that only documents QWEN_INSTALL_VERSION in comments', async () => {
    const { buildHostedInstallationAssets } = await import(
      hostedInstallationScriptUrl
    );
    const tmpRoot = mkdtempSync(path.join(tmpdir(), 'qwen-hosted-root-'));
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-hosted-install-'));
    const sourceDir = path.join(tmpRoot, 'scripts', 'installation');

    try {
      mkdirSync(sourceDir, { recursive: true });
      writeFileSync(
        path.join(sourceDir, 'install-qwen-standalone.sh'),
        STUB_SH_CONTENT,
      );
      writeFileSync(
        path.join(sourceDir, 'install-qwen-standalone.bat'),
        STUB_BAT_CONTENT,
      );
      // ps1 contains the exact docstring shipped in production
      // ("$env:QWEN_INSTALL_VERSION = 'vX.Y.Z'") as a `#` comment; the
      // forbidden-pattern guard must not regress on that documented example.
      //
      // 日本語
      // ps1 には本番で出荷している説明文（"$env:QWEN_INSTALL_VERSION = 'vX.Y.Z'"）が `#` コメントとして
      // 含まれている。禁止パターンのガードが、この説明用の例を誤検知するようになってはいけない。
      writeFileSync(
        path.join(sourceDir, 'install-qwen-standalone.ps1'),
        '# To pin a specific release, set $env:QWEN_INSTALL_VERSION before invoking,\n' +
          "# e.g. $env:QWEN_INSTALL_VERSION = 'vX.Y.Z'. This is equivalent to passing\n" +
          '# --version vX.Y.Z to install-qwen-standalone.bat directly.\n' +
          '$tmp = Get-FileHash $env:TEMP\n' +
          '# SHA256SUMS\n' +
          '& $qwenInstallerPath @args\n',
      );
      writeFileSync(
        path.join(sourceDir, 'uninstall-qwen-standalone.sh'),
        STUB_UNINSTALL_SH_CONTENT,
      );
      writeFileSync(
        path.join(sourceDir, 'uninstall-qwen-standalone.ps1'),
        STUB_UNINSTALL_PS1_CONTENT,
      );

      // Build should succeed (only resolves; throws would fail the test).
      // ビルドは成功するはず（resolve するだけ。例外が出ればテストが失敗する）。
      await buildHostedInstallationAssets(tmpDir, { root: tmpRoot });
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 【補足】出力先に古い資産（以前の別名 install など）が残っていたら誤って配信しないようエラーにする。
  it('rejects stale hosted installation assets in the output directory', async () => {
    const { buildHostedInstallationAssets } = await import(
      hostedInstallationScriptUrl
    );
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-hosted-install-'));

    try {
      writeFileSync(path.join(tmpDir, 'install'), 'stale alias');

      await expect(buildHostedInstallationAssets(tmpDir)).rejects.toThrow(
        /Unexpected hosted installer asset: install/,
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 【補足】以下は verifyReleaseDirectory()（ローカルのリリースディレクトリ検証）のテスト。
  // writeStandaloneReleaseAssets() で正しい成果物一式を作り、改ざん・欠落・余分なファイルを検出できるか確認する。
  it('verifies release asset directory contents and checksums', async () => {
    const { EXPECTED_STANDALONE_ARCHIVE_NAMES, verifyReleaseDirectory } =
      await import(installationReleaseVerificationScriptUrl);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-release-verify-'));

    try {
      writeStandaloneReleaseAssets(tmpDir, EXPECTED_STANDALONE_ARCHIVE_NAMES);
      await expect(verifyReleaseDirectory(tmpDir)).resolves.not.toThrow();

      appendFileSync(
        path.join(tmpDir, EXPECTED_STANDALONE_ARCHIVE_NAMES[0]),
        'tamper',
      );
      await expect(verifyReleaseDirectory(tmpDir)).rejects.toThrow(
        new RegExp(
          `Checksum mismatch for ${escapeRegExp(EXPECTED_STANDALONE_ARCHIVE_NAMES[0])}`,
        ),
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects missing release archives and unexpected checksum entries', async () => {
    const { EXPECTED_STANDALONE_ARCHIVE_NAMES, verifyReleaseDirectory } =
      await import(installationReleaseVerificationScriptUrl);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-release-verify-'));

    try {
      writeStandaloneReleaseAssets(tmpDir, EXPECTED_STANDALONE_ARCHIVE_NAMES);
      rmSync(path.join(tmpDir, EXPECTED_STANDALONE_ARCHIVE_NAMES[0]));
      await expect(verifyReleaseDirectory(tmpDir)).rejects.toThrow(
        /Missing release asset: qwen-code-/,
      );

      writeStandaloneReleaseAssets(tmpDir, EXPECTED_STANDALONE_ARCHIVE_NAMES);
      writeStandaloneReleaseChecksums(tmpDir, [
        ...EXPECTED_STANDALONE_ARCHIVE_NAMES,
        'qwen-code-extra.tar.gz',
      ]);
      await expect(verifyReleaseDirectory(tmpDir)).rejects.toThrow(
        /Unexpected release asset checksum: qwen-code-extra\.tar\.gz/,
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects unexpected files and non-file release assets', async () => {
    const { EXPECTED_STANDALONE_ARCHIVE_NAMES, verifyReleaseDirectory } =
      await import(installationReleaseVerificationScriptUrl);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-release-verify-'));

    try {
      writeStandaloneReleaseAssets(tmpDir, EXPECTED_STANDALONE_ARCHIVE_NAMES);
      writeFileSync(path.join(tmpDir, '.DS_Store'), '');
      await expect(verifyReleaseDirectory(tmpDir)).rejects.toThrow(
        /Unexpected file\(s\) in release directory: \.DS_Store/,
      );

      rmSync(path.join(tmpDir, '.DS_Store'));
      rmSync(path.join(tmpDir, EXPECTED_STANDALONE_ARCHIVE_NAMES[0]));
      mkdirSync(path.join(tmpDir, EXPECTED_STANDALONE_ARCHIVE_NAMES[0]));
      await expect(verifyReleaseDirectory(tmpDir)).rejects.toThrow(
        /Release asset is not a regular file: qwen-code-/,
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('gates opentui-preview archives behind the preview flag', async () => {
    const { standaloneArchiveNames, verifyReleaseDirectory } = await import(
      installationReleaseVerificationScriptUrl
    );
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-release-preview-'));

    try {
      writeStandaloneReleaseAssets(
        tmpDir,
        standaloneArchiveNames({ includeOpentuiPreview: true }),
      );
      await expect(
        verifyReleaseDirectory(tmpDir, {
          archiveNames: standaloneArchiveNames({ includeOpentuiPreview: true }),
        }),
      ).resolves.not.toThrow();
      await expect(verifyReleaseDirectory(tmpDir)).rejects.toThrow(
        /Unexpected release asset checksum: qwen-code-darwin-arm64-opentui-preview\.tar\.gz/,
      );

      const output = execFileSync(
        process.execPath,
        [
          'scripts/verify-installation-release.js',
          '--dir',
          tmpDir,
          '--list-release-asset-paths',
          '--include-opentui-preview',
        ],
        { encoding: 'utf8' },
      );
      expect(output.trim().split('\n')).toEqual(
        [
          ...standaloneArchiveNames({ includeOpentuiPreview: true }),
          'SHA256SUMS',
        ].map((assetName) => path.join(tmpDir, assetName)),
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 【補足】成果物や SHA256SUMS がシンボリックリンクだと、検証対象と実際にアップロードされる
  // 内容がすり替わる恐れがあるため、通常ファイル以外は拒否することを確認する。
  itOnUnix('rejects symlinked release assets and checksum files', async () => {
    const { EXPECTED_STANDALONE_ARCHIVE_NAMES, verifyReleaseDirectory } =
      await import(installationReleaseVerificationScriptUrl);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-release-verify-'));
    let linkedAsset = '';
    let linkedChecksums = '';

    try {
      writeStandaloneReleaseAssets(tmpDir, EXPECTED_STANDALONE_ARCHIVE_NAMES);
      const assetName = EXPECTED_STANDALONE_ARCHIVE_NAMES[0];
      const assetPath = path.join(tmpDir, assetName);
      linkedAsset = path.join(tmpDir, '..', `${assetName}.linked`);
      writeFileSync(linkedAsset, `${assetName}\n`);
      rmSync(assetPath);
      symlinkSync(linkedAsset, assetPath);

      await expect(verifyReleaseDirectory(tmpDir)).rejects.toThrow(
        /Release asset is not a regular file: qwen-code-/,
      );

      rmSync(assetPath);
      writeFileSync(assetPath, `${assetName}\n`);
      const checksumPath = path.join(tmpDir, 'SHA256SUMS');
      linkedChecksums = path.join(tmpDir, '..', 'SHA256SUMS.linked');
      writeFileSync(linkedChecksums, readScript(checksumPath));
      rmSync(checksumPath);
      symlinkSync(linkedChecksums, checksumPath);

      await expect(verifyReleaseDirectory(tmpDir)).rejects.toThrow(
        /SHA256SUMS is not a regular file/,
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      if (linkedAsset) rmSync(linkedAsset, { force: true });
      if (linkedChecksums) rmSync(linkedChecksums, { force: true });
    }
  });

  // 【補足】以下は verifyReleaseBaseUrl()（公開 URL 上のリリース成果物検証）のテスト。
  // fetchImpl を差し替えて実ネットワークに出ずに検証する。https 強制、リダイレクト不許可、
  // プライベートアドレス拒否は SSRF（サーバー側から内部ネットワークへ不正アクセスさせる攻撃）対策。
  it('verifies release asset URLs from SHA256SUMS', async () => {
    const { EXPECTED_STANDALONE_ARCHIVE_NAMES, verifyReleaseBaseUrl } =
      await import(installationReleaseVerificationScriptUrl);
    const checksumContent = placeholderChecksumContent(
      EXPECTED_STANDALONE_ARCHIVE_NAMES,
    );
    const fetchedUrls = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await expect(
        verifyReleaseBaseUrl('https://example.com/qwen-code/v0.0.0', {
          fetchImpl: async (url, options = {}) => {
            fetchedUrls.push([url, options.method || 'GET', !!options.signal]);
            if (url.endsWith('/SHA256SUMS')) {
              return new Response(checksumContent);
            }
            const assetName = EXPECTED_STANDALONE_ARCHIVE_NAMES.find((name) =>
              url.endsWith(`/${name}`),
            );
            return new Response(`${assetName}\n`);
          },
        }),
      ).resolves.not.toThrow();
    } finally {
      warnSpy.mockRestore();
    }

    expect(fetchedUrls).toContainEqual([
      'https://example.com/qwen-code/v0.0.0/SHA256SUMS',
      'GET',
      true,
    ]);
    for (const assetName of EXPECTED_STANDALONE_ARCHIVE_NAMES) {
      expect(fetchedUrls).toContainEqual([
        `https://example.com/qwen-code/v0.0.0/${assetName}`,
        'GET',
        true,
      ]);
    }
    expect(warnSpy).not.toHaveBeenCalled();
    for (const [url] of fetchedUrls) {
      expect(url).not.toMatch(/install-qwen\.(sh|bat|ps1)$/);
      expect(url).not.toMatch(/\/install$/);
    }
  });

  it('rejects remote release archives whose downloaded hash differs', async () => {
    const { EXPECTED_STANDALONE_ARCHIVE_NAMES, verifyReleaseBaseUrl } =
      await import(installationReleaseVerificationScriptUrl);
    const checksumContent = placeholderChecksumContent(
      EXPECTED_STANDALONE_ARCHIVE_NAMES,
    );

    await expect(
      verifyReleaseBaseUrl('https://example.com/qwen-code/v0.0.0', {
        fetchImpl: async (url) => {
          if (url.endsWith('/SHA256SUMS')) {
            return new Response(checksumContent);
          }
          const assetName = EXPECTED_STANDALONE_ARCHIVE_NAMES.find((name) =>
            url.endsWith(`/${name}`),
          );
          if (assetName === EXPECTED_STANDALONE_ARCHIVE_NAMES[0]) {
            return new Response('tampered\n');
          }
          return new Response(`${assetName}\n`);
        },
      }),
    ).rejects.toThrow(/Checksum mismatch for qwen-code-/);
  });

  it('rejects a release base URL that is not https', async () => {
    const { verifyReleaseBaseUrl } = await import(
      installationReleaseVerificationScriptUrl
    );

    await expect(verifyReleaseBaseUrl('file:///tmp/release/')).rejects.toThrow(
      /--base-url must use https/,
    );
    await expect(
      verifyReleaseBaseUrl('http://example.com/release/'),
    ).rejects.toThrow(/--base-url must use https/);
  });

  // 【補足】302 リダイレクトでクラウドのメタデータ URL（169.254.169.254）へ誘導される攻撃を想定し、
  // fetch を redirect: 'manual' で呼んでリダイレクト応答自体をエラーにすることを確認する。
  it('does not follow remote release redirects', async () => {
    const { verifyReleaseBaseUrl } = await import(
      installationReleaseVerificationScriptUrl
    );
    const fetchedOptions = [];

    await expect(
      verifyReleaseBaseUrl('https://example.com/qwen-code/v0.0.0', {
        fetchImpl: async (_url, options = {}) => {
          fetchedOptions.push(options);
          return new Response(null, {
            status: 302,
            headers: { Location: 'https://169.254.169.254/latest/meta-data/' },
          });
        },
      }),
    ).rejects.toThrow(/Redirect responses are not allowed/);

    expect(fetchedOptions).toHaveLength(1);
    expect(fetchedOptions[0].redirect).toBe('manual');
  });

  it('does not follow remote archive body redirects', async () => {
    const { EXPECTED_STANDALONE_ARCHIVE_NAMES, verifyReleaseBaseUrl } =
      await import(installationReleaseVerificationScriptUrl);
    const checksumContent = placeholderChecksumContent(
      EXPECTED_STANDALONE_ARCHIVE_NAMES,
    );
    const redirectedAsset = EXPECTED_STANDALONE_ARCHIVE_NAMES[0];

    await expect(
      verifyReleaseBaseUrl('https://example.com/qwen-code/v0.0.0', {
        fetchImpl: async (url) => {
          if (url.endsWith('/SHA256SUMS')) {
            return new Response(checksumContent);
          }
          if (url.endsWith(`/${redirectedAsset}`)) {
            return new Response(null, {
              status: 302,
              headers: {
                Location: 'https://169.254.169.254/latest/meta-data/',
              },
            });
          }
          const assetName = EXPECTED_STANDALONE_ARCHIVE_NAMES.find((name) =>
            url.endsWith(`/${name}`),
          );
          return new Response(`${assetName}\n`);
        },
      }),
    ).rejects.toThrow(/Redirect responses are not allowed/);
  });

  it('rejects private release base URLs at the verification entry point', async () => {
    const { verifyReleaseBaseUrl } = await import(
      installationReleaseVerificationScriptUrl
    );

    await expect(
      verifyReleaseBaseUrl('https://127.0.0.1/releases/'),
    ).rejects.toThrow(/must not target a private network/);
    await expect(
      verifyReleaseBaseUrl('https://169.254.169.254/latest/meta-data/'),
    ).rejects.toThrow(/must not target a private network/);
    await expect(
      verifyReleaseBaseUrl('https://sub.localhost./releases/'),
    ).rejects.toThrow(/must not target a private network/);
    // IPv4-mapped IPv6
    // IPv4 射影 IPv6 アドレス（IPv4-mapped IPv6）
    await expect(
      verifyReleaseBaseUrl('https://[::ffff:127.0.0.1]/releases/'),
    ).rejects.toThrow(/must not target a private network/);
    // IPv4-compatible IPv6
    // IPv4 互換 IPv6 アドレス（IPv4-compatible IPv6）
    await expect(
      verifyReleaseBaseUrl('https://[::7f00:1]/releases/'),
    ).rejects.toThrow(/must not target a private network/);
  });

  // 【補足】HEAD リクエストだけでは中身の正しさが分からないため、本体を GET で取得して
  // ハッシュを照合することを確認する。
  it('downloads release archive bodies instead of relying on HEAD probes', async () => {
    const { EXPECTED_STANDALONE_ARCHIVE_NAMES, verifyReleaseBaseUrl } =
      await import(installationReleaseVerificationScriptUrl);
    const checksumContent = placeholderChecksumContent(
      EXPECTED_STANDALONE_ARCHIVE_NAMES,
    );
    const fetchedUrls = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await expect(
        verifyReleaseBaseUrl('https://example.com/qwen-code/v0.0.0', {
          fetchImpl: async (url, options = {}) => {
            const method = options.method || 'GET';
            const range = options.headers?.Range || '';
            fetchedUrls.push([url, method, range]);
            if (url.endsWith('/SHA256SUMS')) {
              return new Response(checksumContent);
            }
            if (method === 'HEAD') {
              return new Response(null, { status: 405 });
            }
            const assetName = EXPECTED_STANDALONE_ARCHIVE_NAMES.find((name) =>
              url.endsWith(`/${name}`),
            );
            return new Response(`${assetName}\n`);
          },
        }),
      ).resolves.not.toThrow();
    } finally {
      warnSpy.mockRestore();
    }

    for (const assetName of EXPECTED_STANDALONE_ARCHIVE_NAMES) {
      const assetUrl = `https://example.com/qwen-code/v0.0.0/${assetName}`;
      expect(fetchedUrls).toContainEqual([assetUrl, 'GET', '']);
      expect(fetchedUrls).not.toContainEqual([assetUrl, 'HEAD', '']);
    }
  });

  it('reports each unavailable asset with its reason', async () => {
    const { EXPECTED_STANDALONE_ARCHIVE_NAMES, verifyReleaseBaseUrl } =
      await import(installationReleaseVerificationScriptUrl);
    const checksumContent = placeholderChecksumContent(
      EXPECTED_STANDALONE_ARCHIVE_NAMES,
    );
    const unavailableAsset = EXPECTED_STANDALONE_ARCHIVE_NAMES[0];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await expect(
        verifyReleaseBaseUrl('https://example.com/qwen-code/v0.0.0', {
          fetchImpl: async (url) => {
            if (url.endsWith('/SHA256SUMS')) {
              return new Response(checksumContent);
            }
            // The first asset always fails (HEAD and Range); the rest succeed
            // on HEAD. Verifier should list only the failing one in the error.
            //
            // 日本語
            // 最初の資産だけ常に失敗し（HEAD でも Range 付き GET でも）、残りは HEAD で成功する。
            // 検証側はエラーメッセージに失敗したものだけを列挙すべき。
            if (url.endsWith(`/${unavailableAsset}`)) {
              return new Response(null, { status: 404 });
            }
            const assetName = EXPECTED_STANDALONE_ARCHIVE_NAMES.find((name) =>
              url.endsWith(`/${name}`),
            );
            return new Response(`${assetName}\n`);
          },
        }),
      ).rejects.toThrow(
        new RegExp(
          `Unavailable or invalid release asset\\(s\\): ${escapeRegExp(unavailableAsset)} \\(.*\\)`,
        ),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('reports a single error when every asset URL is unavailable', async () => {
    const { EXPECTED_STANDALONE_ARCHIVE_NAMES, verifyReleaseBaseUrl } =
      await import(installationReleaseVerificationScriptUrl);
    const checksumContent = placeholderChecksumContent(
      EXPECTED_STANDALONE_ARCHIVE_NAMES,
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await expect(
        verifyReleaseBaseUrl('https://example.com/qwen-code/v0.0.0', {
          fetchImpl: async (url) => {
            if (url.endsWith('/SHA256SUMS')) {
              return new Response(checksumContent);
            }
            return new Response(null, { status: 503 });
          },
        }),
      ).rejects.toThrow(
        new RegExp(
          `All ${EXPECTED_STANDALONE_ARCHIVE_NAMES.length} release asset URLs are unavailable; check --base-url: https://example\\.com/qwen-code/v0\\.0\\.0/`,
        ),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('parses SHA256SUMS even when the file starts with a UTF-8 BOM', async () => {
    const { EXPECTED_STANDALONE_ARCHIVE_NAMES, verifyReleaseBaseUrl } =
      await import(installationReleaseVerificationScriptUrl);
    const checksumContent =
      '\uFEFF' + placeholderChecksumContent(EXPECTED_STANDALONE_ARCHIVE_NAMES);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await expect(
        verifyReleaseBaseUrl('https://example.com/qwen-code/v0.0.0', {
          fetchImpl: async (url) => {
            if (url.endsWith('/SHA256SUMS')) {
              return new Response(checksumContent);
            }
            const assetName = EXPECTED_STANDALONE_ARCHIVE_NAMES.find((name) =>
              url.endsWith(`/${name}`),
            );
            return new Response(`${assetName}\n`);
          },
        }),
      ).resolves.not.toThrow();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('prints explicit release asset paths for GitHub release upload', async () => {
    const { EXPECTED_RELEASE_ASSET_NAMES, EXPECTED_STANDALONE_ARCHIVE_NAMES } =
      await import(installationReleaseVerificationScriptUrl);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-release-list-'));

    try {
      writeStandaloneReleaseAssets(tmpDir, EXPECTED_STANDALONE_ARCHIVE_NAMES);

      const output = execFileSync(
        process.execPath,
        [
          'scripts/verify-installation-release.js',
          '--dir',
          tmpDir,
          '--list-release-asset-paths',
        ],
        { encoding: 'utf8' },
      );

      expect(output.trim().split('\n')).toEqual(
        EXPECTED_RELEASE_ASSET_NAMES.map((assetName) =>
          path.join(tmpDir, assetName),
        ),
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 【補足】ここから下は create-standalone-package.js を子プロセスで実際に実行するテスト。
  // 偽の dist/ と偽のランタイムアーカイブを用意し、アーカイブ作成の成否と中身を確認する。
  // このテストは node 実行ファイルを含まないランタイムアーカイブを拒否することを確認する。
  it('rejects a runtime archive without a Node executable', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

    try {
      const target = process.platform === 'win32' ? 'win-x64' : 'linux-x64';
      const fakeRuntimeArchive =
        process.platform === 'win32'
          ? createBadWindowsNodeArchive(tmpDir)
          : createBadUnixNodeArchive(tmpDir);

      expect(() =>
        execFileSync(
          'node',
          [
            'scripts/create-standalone-package.js',
            '--target',
            target,
            '--node-archive',
            fakeRuntimeArchive,
            '--out-dir',
            path.join(tmpDir, 'out'),
            '--version',
            '0.0.0-test',
          ],
          { stdio: 'pipe' },
        ),
      ).toThrow(/Node\.js runtime for .* must contain/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  // 【補足】dist/cli-entry.js（スタンドアロン用の起動ラッパー）が無いと、対処法
  // （npm run prepare:package）付きのエラーで止まることを確認する。
  itWithZip('requires the standalone cli-entry wrapper in dist', () => {
    const createdDist = ensureMinimalDist({ includeCliEntry: false });
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

    try {
      expect(() =>
        execFileSync(
          'node',
          [
            'scripts/create-standalone-package.js',
            '--target',
            'win-x64',
            '--node-archive',
            createFakeWindowsNodeArchive(tmpDir),
            '--out-dir',
            path.join(tmpDir, 'out'),
            '--version',
            '0.0.0-test',
          ],
          { stdio: 'pipe' },
        ),
      ).toThrow(
        /Required dist asset missing: .*cli-entry\.js[\s\S]*npm run prepare:package/,
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  // 【補足】Generated UI の必須資産が 1 つでも欠けたら、ランタイム展開より前に失敗することを確認する。
  it.each([
    'main.js',
    'app.html',
    'skills/generated-ui/SKILL.md',
    'THIRD_PARTY_NOTICES.txt',
  ])('requires the standalone Generated UI asset %s', (asset) => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));
    try {
      rmSync(path.resolve('dist/generated-ui', asset));
      const archive = path.join(tmpDir, 'runtime.tar.gz');
      writeFileSync(
        archive,
        'Not extracted before required assets are checked.',
      );
      expect(() =>
        execFileSync(
          process.execPath,
          [
            'scripts/create-standalone-package.js',
            '--target',
            'linux-x64',
            '--node-archive',
            archive,
            '--out-dir',
            path.join(tmpDir, 'out'),
          ],
          { stdio: 'pipe' },
        ),
      ).toThrow(/Required dist asset missing: .*generated-ui/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  // 【補足】Windows 向け zip アーカイブを作り、展開して qwen.cmd シムなどの中身を確認する。
  itWithZip('packages a win-x64 standalone archive', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

    try {
      const outDir = path.join(tmpDir, 'out');
      execFileSync(
        'node',
        [
          'scripts/create-standalone-package.js',
          '--target',
          'win-x64',
          '--node-archive',
          createFakeWindowsNodeArchive(tmpDir),
          '--out-dir',
          outDir,
          '--version',
          '0.0.0-test',
        ],
        { stdio: 'pipe' },
      );

      const archive = path.join(outDir, 'qwen-code-win-x64.zip');
      const extractDir = path.join(tmpDir, 'extract');
      mkdirSync(extractDir, { recursive: true });
      extractZipForTest(archive, extractDir);

      expect(existsSync(path.join(extractDir, 'qwen-code'))).toBe(true);
      expect(
        existsSync(path.join(extractDir, 'qwen-code', 'bin', 'qwen.cmd')),
      ).toBe(true);
      expect(
        existsSync(path.join(extractDir, 'qwen-code', 'lib', 'cli-entry.js')),
      ).toBe(true);
      expect(
        readScript(path.join(extractDir, 'qwen-code', 'lib', 'mod-worker.js')),
      ).toBe('export {};\n');
      expect(
        existsSync(
          path.join(extractDir, 'qwen-code', 'lib', 'execution-worker.js'),
        ),
      ).toBe(true);
      expect(
        existsSync(path.join(extractDir, 'qwen-code', 'node', 'node.exe')),
      ).toBe(true);
      const shim = readScript(
        path.join(extractDir, 'qwen-code', 'bin', 'qwen.cmd'),
      );
      for (const asset of [
        'main.js',
        'app.html',
        'skills/generated-ui/SKILL.md',
        'THIRD_PARTY_NOTICES.txt',
      ]) {
        expect(
          readScript(
            path.join(extractDir, 'qwen-code/lib/generated-ui', asset),
          ),
        ).toBe('generated-ui asset\n');
      }
      expect(shim).toContain(
        'set "QWEN_CODE_LAUNCHER_PATH=%ROOT%\\bin\\qwen.cmd"',
      );
      expect(shim).toContain(
        '"%ROOT%\\node\\node.exe" "%ROOT%\\lib\\cli-entry.js" %*',
      );
      expect((shim.match(/exit \/b %ERRORLEVEL%/g) || []).length).toBe(1);
      expect(readScript(path.join(outDir, 'SHA256SUMS'))).toContain(
        'qwen-code-win-x64.zip',
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  // 【補足】npm パッケージ専用の成果物（postinstall.js、patches 等）はアーカイブに入れないことを確認する。
  itWithZip('skips npm-only artifacts staged in dist', () => {
    const createdDist = ensureMinimalDist({
      includeNpmPackageArtifacts: true,
    });
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

    try {
      const outDir = path.join(tmpDir, 'out');
      execFileSync(
        'node',
        [
          'scripts/create-standalone-package.js',
          '--target',
          'win-x64',
          '--node-archive',
          createFakeWindowsNodeArchive(tmpDir),
          '--out-dir',
          outDir,
          '--version',
          '0.0.0-test',
        ],
        { stdio: 'pipe' },
      );

      const extractDir = path.join(tmpDir, 'extract');
      mkdirSync(extractDir, { recursive: true });
      extractZipForTest(path.join(outDir, 'qwen-code-win-x64.zip'), extractDir);

      expect(
        existsSync(path.join(extractDir, 'qwen-code', 'lib', 'cli-entry.js')),
      ).toBe(true);
      expect(
        existsSync(path.join(extractDir, 'qwen-code', 'lib', 'postinstall.js')),
      ).toBe(false);
      expect(
        existsSync(path.join(extractDir, 'qwen-code', 'lib', 'patches')),
      ).toBe(false);
      expect(
        existsSync(
          path.join(
            extractDir,
            'qwen-code',
            'lib',
            'export-transcript-document.js',
          ),
        ),
      ).toBe(false);
      expect(
        existsSync(
          path.join(
            extractDir,
            'qwen-code',
            'lib',
            'export-transcript-document.css',
          ),
        ),
      ).toBe(false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  // 【補足】環境変数 QWEN_STANDALONE_REQUIRE_AUDIO_CAPTURE_PREBUILD=1 のときは、音声キャプチャの
  // ネイティブ prebuild が無ければ失敗する（リリース時に機能欠落版を出さないためのゲート）。
  it('requires the native audio prebuild when release packaging opts in', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));
    const target = process.platform === 'win32' ? 'win-x64' : 'linux-x64';
    const prebuildDirName =
      process.platform === 'win32' ? 'win32-x64' : 'linux-x64';
    const fakeRuntimeArchive =
      process.platform === 'win32'
        ? createFakeWindowsNodeArchive(tmpDir)
        : createFakeNodeArchive(tmpDir);

    try {
      expect(() =>
        execFileSync(
          'node',
          [
            'scripts/create-standalone-package.js',
            '--target',
            target,
            '--node-archive',
            fakeRuntimeArchive,
            '--out-dir',
            path.join(tmpDir, 'out'),
            '--version',
            '0.0.0-test',
          ],
          {
            env: {
              ...process.env,
              QWEN_STANDALONE_REQUIRE_AUDIO_CAPTURE_PREBUILD: '1',
            },
            stdio: 'pipe',
          },
        ),
      ).toThrow(new RegExp(`audio-capture prebuild.*${prebuildDirName}`));
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  it('requires a native audio prebuild file when release packaging opts in', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));
    const target = process.platform === 'win32' ? 'win-x64' : 'linux-x64';
    const prebuildDirName =
      process.platform === 'win32' ? 'win32-x64' : 'linux-x64';
    const fakeRuntimeArchive =
      process.platform === 'win32'
        ? createFakeWindowsNodeArchive(tmpDir)
        : createFakeNodeArchive(tmpDir);
    const prebuildDir = path.join(
      'packages',
      'audio-capture',
      'prebuilds',
      prebuildDirName,
    );
    const createdPrebuildDir = !existsSync(prebuildDir);

    try {
      mkdirSync(prebuildDir, { recursive: true });

      expect(() =>
        execFileSync(
          'node',
          [
            'scripts/create-standalone-package.js',
            '--target',
            target,
            '--node-archive',
            fakeRuntimeArchive,
            '--out-dir',
            path.join(tmpDir, 'out'),
            '--version',
            '0.0.0-test',
          ],
          {
            env: {
              ...process.env,
              QWEN_STANDALONE_REQUIRE_AUDIO_CAPTURE_PREBUILD: '1',
            },
            stdio: 'pipe',
          },
        ),
      ).toThrow(new RegExp(`audio-capture prebuild.*${prebuildDirName}`));
    } finally {
      if (createdPrebuildDir) {
        rmSync(prebuildDir, { recursive: true, force: true });
      }
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  // 【補足】Unix 向けアーカイブを作り、bin/qwen シムが同梱 node で lib/cli-entry.js を起動することを確認する。
  itOnUnix(
    'packages a Unix standalone archive through the CLI entry wrapper',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const extractDir = path.join(tmpDir, 'extract');
        mkdirSync(extractDir, { recursive: true });
        execFileSync('tar', ['-xzf', archive, '-C', extractDir], {
          stdio: 'ignore',
        });

        expect(
          existsSync(path.join(extractDir, 'qwen-code', 'lib', 'cli-entry.js')),
        ).toBe(true);
        expect(
          readScript(
            path.join(extractDir, 'qwen-code', 'lib', 'mod-worker.js'),
          ),
        ).toBe('export {};\n');
        const shim = readScript(
          path.join(extractDir, 'qwen-code', 'bin', 'qwen'),
        );
        expect(shim).toContain(
          'QWEN_CODE_LAUNCHER_PATH="$ROOT/bin/qwen" exec "$ROOT/node/bin/node" "$ROOT/lib/cli-entry.js" "$@"',
        );
      } finally {
        restoreMinimalDist(createdDist);
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】以下は、ネイティブモジュール（audio-capture / clipboard / node-pty）の同梱内容のテスト。
  // 不要なテスト成果物やデバッグシンボル（.pdb）を含めず、ターゲットに合うものだけを入れることを確認する。
  itOnUnix('does not package audio-capture test artifacts', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));
    const prebuildDir = path.join(
      'packages',
      'audio-capture',
      'prebuilds',
      'linux-x64',
    );
    const prebuildFile = path.join(
      prebuildDir,
      '@qwen-code+audio-capture.node',
    );
    const createdPrebuildDir = !existsSync(prebuildDir);
    const createdPrebuild = !existsSync(prebuildFile);

    try {
      mkdirSync(prebuildDir, { recursive: true });
      if (createdPrebuild) {
        writeFileSync(prebuildFile, 'fake native addon\n');
      }

      const archive = packageFakeStandalone(tmpDir);
      const extractDir = path.join(tmpDir, 'extract');
      mkdirSync(extractDir, { recursive: true });
      execFileSync('tar', ['-xzf', archive, '-C', extractDir], {
        stdio: 'ignore',
      });

      const addonDist = path.join(
        extractDir,
        'qwen-code',
        'lib',
        'node_modules',
        '@qwen-code',
        'audio-capture',
        'dist',
      );
      expect(existsSync(path.join(addonDist, 'index.js'))).toBe(true);
      expect(existsSync(path.join(addonDist, 'platform.test.js'))).toBe(false);
      expect(existsSync(path.join(addonDist, 'platform.test.d.ts'))).toBe(
        false,
      );
      expect(existsSync(path.join(addonDist, 'platform.test.js.map'))).toBe(
        false,
      );
    } finally {
      if (createdPrebuild) {
        rmSync(prebuildFile, { force: true });
      }
      if (createdPrebuildDir) {
        rmSync(prebuildDir, { recursive: true, force: true });
      }
      restoreMinimalDist(createdDist);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  itOnUnix('packages only the matching clipboard native addon', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

    try {
      const nativeModulesDir = createFakeClipboardModules(tmpDir, [
        '@teddyzhu/clipboard-linux-x64-gnu',
        '@teddyzhu/clipboard-darwin-arm64',
      ]);
      const archive = packageFakeStandalone(tmpDir, {}, { nativeModulesDir });
      const extractDir = path.join(tmpDir, 'extract');
      mkdirSync(extractDir, { recursive: true });
      execFileSync('tar', ['-xzf', archive, '-C', extractDir], {
        stdio: 'ignore',
      });

      const clipboardScope = path.join(
        extractDir,
        'qwen-code',
        'lib',
        'node_modules',
        '@teddyzhu',
      );
      expect(
        existsSync(path.join(clipboardScope, 'clipboard', 'index.js')),
      ).toBe(true);
      expect(
        existsSync(
          path.join(
            clipboardScope,
            'clipboard-linux-x64-gnu',
            'clipboard.linux-x64-gnu.node',
          ),
        ),
      ).toBe(true);
      expect(
        existsSync(path.join(clipboardScope, 'clipboard-darwin-arm64')),
      ).toBe(false);
    } finally {
      restoreMinimalDist(createdDist);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  itOnUnix('does not package node-pty debug symbols', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

    try {
      const nativeModulesDir = createFakeNodePtyModules(tmpDir);
      const archive = packageFakeStandalone(tmpDir, {}, { nativeModulesDir });
      const extractDir = path.join(tmpDir, 'extract');
      mkdirSync(extractDir, { recursive: true });
      execFileSync('tar', ['-xzf', archive, '-C', extractDir], {
        stdio: 'ignore',
      });

      // win-x64 is the target that ships PDBs, but the prebuild directory is
      // the only thing that varies per target and the filter keys off the file
      // name, so staging them under linux-x64's layout pins the same line
      // without a Windows host.
      //
      // 日本語
      // デバッグシンボル（PDB）を同梱するのは win-x64 だが、ターゲットごとに変わるのは prebuild の
      // ディレクトリだけで、除外判定はファイル名で行う。だから linux-x64 の配置で置いても同じ処理行を
      // 固定でき、Windows ホストが不要になる。
      const prebuildDir = path.join(
        extractDir,
        'qwen-code',
        'lib',
        'node_modules',
        '@lydell',
        'node-pty-linux-x64',
        'prebuilds',
        'linux-x64',
      );
      expect(existsSync(path.join(prebuildDir, 'pty.node'))).toBe(true);
      expect(existsSync(path.join(prebuildDir, 'pty.pdb'))).toBe(false);
      expect(existsSync(path.join(prebuildDir, 'conpty.pdb'))).toBe(false);
    } finally {
      restoreMinimalDist(createdDist);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 【補足】QWEN_STANDALONE_REQUIRE_NODE_PTY_PREBUILD=1（ゲート ON）のとき、node-pty の prebuild が
  // 無ければリリースビルドを失敗させることを Node/Bun 両フレーバーで確認する。
  itOnUnix.each(['node', 'bun'])(
    'fails the release build when a node-pty prebuild is missing under %s',
    (runtime) => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

      try {
        const nativeModulesDir = createFakeNodePtyModulesWithoutAddon(tmpDir);

        // `Required ` is what separates the fatal gate from the degrade arm:
        // copyNodePtyAddon emits the same message on both, so a prefix-less
        // match is also satisfied by the warning a build prints before dying
        // for an unrelated reason.
        //
        // 日本語
        // `Required ` が、致命的エラーにするゲート側と、機能を落として続行する側を区別する目印になる。
        // copyNodePtyAddon はどちらでも同じメッセージを出すので、接頭辞なしで照合すると、無関係な理由で
        // 失敗するビルドが事前に出す警告にも一致してしまう。
        expect(() =>
          packageFakeStandalone(
            tmpDir,
            {},
            {
              nativeModulesDir,
              runtime,
              env: { QWEN_STANDALONE_REQUIRE_NODE_PTY_PREBUILD: '1' },
            },
          ),
        ).toThrow(/Required node-pty packages for linux-x64/);
      } finally {
        restoreMinimalDist(createdDist);
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】ゲート OFF のときは失敗させず、node-pty 抜きのアーカイブを作って続行することを確認する。
  itOnUnix('still builds a PTY-less archive when the gate is off', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

    try {
      const nativeModulesDir = createFakeNodePtyModulesWithoutAddon(tmpDir);

      // The converse arm: a polarity flip on the gate would throw here instead
      // of building, and degrade still has to ship an archive — just without
      // the addon it could not find.
      //
      // 日本語
      // 逆側の確認: ゲートの判定が反転するとここでビルドせず例外になる。機能を落とす側でも
      // アーカイブは出荷されなければならない（見つからなかったアドオンが入っていないだけ）。
      const archive = packageFakeStandalone(tmpDir, {}, { nativeModulesDir });
      const extractDir = path.join(tmpDir, 'extract');
      mkdirSync(extractDir, { recursive: true });
      execFileSync('tar', ['-xzf', archive, '-C', extractDir], {
        stdio: 'ignore',
      });

      expect(
        existsSync(
          path.join(
            extractDir,
            'qwen-code',
            'lib',
            'node_modules',
            '@lydell',
            'node-pty-linux-x64',
          ),
        ),
      ).toBe(false);
    } finally {
      restoreMinimalDist(createdDist);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // The two gate arms above stage linux-x64, the one target whose prebuild dir
  // name equals its target name, so neither can tell `prebuildDirName` apart
  // from `target` in copyNodePtyAddon. win-x64 is the dialect where the two
  // diverge ('win-x64' -> 'win32-x64'), and packaging it with the gate on
  // reddens a swap of either name. Nothing here is POSIX-specific — the
  // packager is host-independent — so this arm is live on every lane instead
  // of only on test_windows.
  //
  // 日本語
  // 上の 2 つのゲートのテストは linux-x64 を使うが、これは prebuild ディレクトリ名とターゲット名が
  // 一致する唯一のターゲットなので、copyNodePtyAddon 内の `prebuildDirName` と `target` を取り違えても
  // 区別できない。win-x64 は両者が異なる（win-x64 -> win32-x64）ため、ゲート ON で梱包すれば
  // どちらの名前を取り違えても赤くなる。POSIX 固有の処理は無い（梱包処理はホスト非依存）ので、
  // このケースは test_windows だけでなくすべての CI レーンで有効にしている。
  itWithZip(
    'bundles the win-x64 node-pty prebuild under its win32-x64 dir name',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

      try {
        const nativeModulesDir = createFakeNodePtyModules(tmpDir, {
          prebuildDirName: 'win32-x64',
          clipboard: '@teddyzhu/clipboard-win32-x64-msvc',
        });
        const archive = packageFakeStandalone(
          tmpDir,
          {},
          {
            nativeModulesDir,
            target: 'win-x64',
            nodeArchive: createFakeWindowsNodeArchive(tmpDir),
            env: { QWEN_STANDALONE_REQUIRE_NODE_PTY_PREBUILD: '1' },
          },
        );
        const extractDir = path.join(tmpDir, 'extract');
        mkdirSync(extractDir, { recursive: true });
        extractZipForTest(archive, extractDir);

        const scopedDir = path.join(
          extractDir,
          'qwen-code',
          'lib',
          'node_modules',
          '@lydell',
        );
        expect(
          existsSync(
            path.join(
              scopedDir,
              'node-pty-win32-x64',
              'prebuilds',
              'win32-x64',
              'pty.node',
            ),
          ),
        ).toBe(true);
        // The staged package name comes from the prebuild dir, never from the
        // target name, so the target-spelled directory must not exist.
        //
        // 日本語
        // 同梱パッケージ名は prebuild ディレクトリ名から決まり、ターゲット名からは決して作られない。
        // したがってターゲット名表記のディレクトリは存在してはいけない。
        const targetSpelled = path.join(scopedDir, 'node-pty-win-x64');
        expect(existsSync(targetSpelled)).toBe(false);
      } finally {
        restoreMinimalDist(createdDist);
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】Bun フレーバーの win-x64 版だけは node-pty を同梱しない（【推測】Bun on Windows では
  // node-pty のネイティブアドオンが使えないため）。ゲート ON でも失敗しないことを確認する。
  itWithZip('omits node-pty only from the win-x64 bun archive', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));
    try {
      const nativeModulesDir = createFakeNodePtyModules(tmpDir, {
        prebuildDirName: 'win32-x64',
        clipboard: '@teddyzhu/clipboard-win32-x64-msvc',
      });
      const archive = packageFakeStandalone(
        tmpDir,
        {},
        {
          nativeModulesDir,
          runtime: 'bun',
          target: 'win-x64',
          nodeArchive: createFakeBunArchive(tmpDir, { target: 'win-x64' }),
          env: { QWEN_STANDALONE_REQUIRE_NODE_PTY_PREBUILD: '1' },
        },
      );
      const extractDir = path.join(tmpDir, 'extract');
      mkdirSync(extractDir, { recursive: true });
      extractZipForTest(archive, extractDir);
      const scope = path.join(
        extractDir,
        'qwen-code',
        'lib',
        'node_modules',
        '@lydell',
      );
      expect(existsSync(path.join(scope, 'node-pty'))).toBe(false);
      expect(existsSync(path.join(scope, 'node-pty-win32-x64'))).toBe(false);
      expect(
        existsSync(path.join(extractDir, 'qwen-code', 'bun', 'bun.exe')),
      ).toBe(true);
    } finally {
      restoreMinimalDist(createdDist);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 【補足】Bun フレーバーは「-opentui-preview」付きのアーカイブ名になり、シムが Bun で起動し、
  // manifest.json に runtime: bun が記録されることを確認する。通常（Node）版との違いも比較する。
  itOnUnix(
    'packages the bun flavor as an opentui-preview archive with a renderer-default shim',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

      try {
        const nativeModulesDir = createFakeNodePtyModules(tmpDir);
        const bunOutDir = path.join(tmpDir, 'out-bun');
        mkdirSync(bunOutDir, { recursive: true });
        execFileSync(
          'node',
          [
            'scripts/create-standalone-package.js',
            '--target',
            'linux-x64',
            '--node-archive',
            createFakeBunArchive(tmpDir),
            '--out-dir',
            bunOutDir,
            '--version',
            '0.0.0-smoke',
            '--runtime',
            'bun',
            '--native-modules-dir',
            nativeModulesDir,
          ],
          {
            stdio: 'pipe',
            env: {
              ...process.env,
              QWEN_STANDALONE_REQUIRE_NODE_PTY_PREBUILD: '',
            },
          },
        );

        const archive = path.join(
          bunOutDir,
          'qwen-code-linux-x64-opentui-preview.tar.gz',
        );
        const extractDir = path.join(tmpDir, 'extract');
        mkdirSync(extractDir, { recursive: true });
        execFileSync('tar', ['-xzf', archive, '-C', extractDir], {
          stdio: 'ignore',
        });

        const packageRoot = path.join(extractDir, 'qwen-code');
        const ptyScope = path.join(
          packageRoot,
          'lib',
          'node_modules',
          '@lydell',
        );
        expect(
          existsSync(path.join(ptyScope, 'node-pty', 'lib', 'index.js')),
        ).toBe(true);
        expect(
          readScript(
            path.join(
              ptyScope,
              'node-pty-linux-x64',
              'prebuilds',
              'linux-x64',
              'pty.node',
            ),
          ),
        ).toBe('native\n');
        const shim = readScript(path.join(packageRoot, 'bin', 'qwen'));
        expect(shim).toContain(
          'export QWEN_TUI_RENDERER="${QWEN_TUI_RENDERER:-opentui}"',
        );
        expect(shim).toContain('exec "$ROOT/bun/bin/bun"');
        expect(readScript(path.join(packageRoot, 'manifest.json'))).toContain(
          '"runtime": "bun"',
        );
        // Installer-compat mirror stays a regular file at the Node layout path.
        // インストーラー互換用のミラーは、Node の配置パスに通常ファイル（シンボリックリンクでない）として残る。
        const compatNode = path.join(packageRoot, 'node', 'bin', 'node');
        expect(existsSync(compatNode)).toBe(true);
        expect(lstatSync(compatNode).isSymbolicLink()).toBe(false);
        expect(readScript(path.join(bunOutDir, 'SHA256SUMS'))).toContain(
          'qwen-code-linux-x64-opentui-preview.tar.gz',
        );

        // The classic flavor keeps a renderer-neutral shim.
        // 通常（classic）フレーバーは、レンダラーに依存しない中立なシムのまま。
        const nodeArchive = packageFakeStandalone(tmpDir);
        expect(nodeArchive).toContain('qwen-code-linux-x64.tar.gz');
        const nodeExtractDir = path.join(tmpDir, 'extract-node');
        mkdirSync(nodeExtractDir, { recursive: true });
        execFileSync('tar', ['-xzf', nodeArchive, '-C', nodeExtractDir], {
          stdio: 'ignore',
        });
        expect(
          readScript(path.join(nodeExtractDir, 'qwen-code', 'bin', 'qwen')),
        ).not.toContain('QWEN_TUI_RENDERER');
      } finally {
        restoreMinimalDist(createdDist);
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】opentui-preview 用の簡易インストーラー（sh / ps1）がチェックサム検証を行い、
  // PATH や本番インストーラーには触れないことを確認する。
  it('ships a thin opentui-preview installer pair', () => {
    const previewInstallShell = readScript(
      'scripts/installation/install-opentui-preview.sh',
    );
    expect(previewInstallShell).toContain('-opentui-preview.tar.gz');
    expect(previewInstallShell).toContain(
      'https://github.com/${REPO}/releases/download/${tag}',
    );
    expect(previewInstallShell).toContain('SHA256SUMS');
    expect(previewInstallShell).toContain('sha256sum');
    expect(previewInstallShell).toContain('shasum -a 256');
    expect(previewInstallShell).toContain('tar -xzf');
    expect(previewInstallShell).toContain(
      'linux-x64 | linux-arm64 | darwin-arm64 | darwin-x64',
    );
    // Scratch-directory install only: never touches PATH or the hosted
    // installer chain.
    //
    // 日本語
    // スクラッチディレクトリへのインストール専用: PATH にもホスティング版インストーラーの連鎖にも触れない。
    expect(previewInstallShell).not.toContain('PATH=');
    expect(previewInstallShell).not.toContain('install-qwen-standalone');

    const previewInstallPs1 = readScript(
      'scripts/installation/install-opentui-preview.ps1',
    );
    expect(previewInstallPs1).toContain('-opentui-preview.zip');
    expect(previewInstallPs1).toContain('releases/download');
    expect(previewInstallPs1).toContain('Get-FileHash -Algorithm SHA256');
    expect(previewInstallPs1).toContain('Expand-Archive');
    expect(previewInstallPs1).not.toContain('$env:PATH');
  });

  // 【補足】簡易インストーラーを実際に実行し、ローカルのアーカイブを展開・再インストールできること、
  // 不正な --tag / --target をネットワークアクセス前に拒否することを確認する。
  itOnUnix('installs a local preview archive with the thin installer', () => {
    const installer = 'scripts/installation/install-opentui-preview.sh';
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-preview-install-'));

    try {
      const archiveRoot = path.join(tmpDir, 'pkg');
      const packageRoot = path.join(archiveRoot, 'qwen-code');
      for (const directory of ['bin', 'bun/bin', 'node/bin', 'lib']) {
        mkdirSync(path.join(packageRoot, directory), { recursive: true });
      }
      writeFileSync(
        path.join(packageRoot, 'manifest.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          version: '0.0.1',
          runtime: 'bun',
          target: `${process.platform}-${process.arch}`,
        }),
      );
      writeFileSync(
        path.join(packageRoot, 'lib/package.json'),
        '{"type":"module"}',
      );
      for (const file of ['lib/cli.js', 'lib/cli-entry.js']) {
        writeFileSync(path.join(packageRoot, file), 'export {};\n');
      }
      for (const file of ['bin/qwen', 'bun/bin/bun', 'node/bin/node']) {
        writeFileSync(path.join(packageRoot, file), '#!/usr/bin/env sh\n');
        chmodSync(path.join(packageRoot, file), 0o755);
      }
      const archive = path.join(
        tmpDir,
        'qwen-code-linux-x64-opentui-preview.tar.gz',
      );
      execFileSync('tar', ['-czf', archive, '-C', archiveRoot, 'qwen-code'], {
        env: { ...process.env, LC_ALL: 'C' },
        stdio: 'ignore',
      });

      const installDir = path.join(tmpDir, 'install');
      const output = execFileSync(
        'sh',
        [installer, '--archive', archive, '--dir', installDir],
        { encoding: 'utf8' },
      );
      expect(output).toContain(`run: ${installDir}/qwen-code/bin/qwen`);
      expect(
        existsSync(path.join(installDir, 'qwen-code', 'bin', 'qwen')),
      ).toBe(true);

      // Reinstalling over an existing directory replaces it cleanly.
      // 既存ディレクトリへの再インストールでも、きれいに置き換えられること。
      execFileSync(
        'sh',
        [installer, '--archive', archive, '--dir', installDir],
        {
          stdio: 'ignore',
        },
      );
      expect(
        existsSync(path.join(installDir, 'qwen-code', 'bin', 'qwen')),
      ).toBe(true);

      // Malformed tags/targets are rejected before any network access.
      // 不正な形式のタグ／ターゲットは、ネットワークにアクセスする前に拒否されること。
      const badTag = spawnSync('sh', [installer, '--tag', '../evil'], {
        encoding: 'utf8',
      });
      expect(badTag.status).not.toBe(0);
      expect(badTag.stderr).toContain('--tag must look like');
      const badTarget = spawnSync(
        'sh',
        [installer, '--tag', 'v0.0.1', '--target', 'win-x64'],
        { encoding: 'utf8' },
      );
      expect(badTarget.status).not.toBe(0);
      expect(badTarget.stderr).toContain('unsupported --target');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 【補足】以下 4 つは、Node ランタイム内のシンボリックリンクの扱い（安全なものは実体化、
  // アーカイブ外を指すものや循環は拒否）と、クリップボード配置の不備検出のテスト。
  itOnUnix('rejects incomplete explicit clipboard staging', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

    try {
      const nativeModulesDir = createFakeClipboardModules(tmpDir, []);
      expect(() =>
        packageFakeStandalone(tmpDir, {}, { nativeModulesDir }),
      ).toThrow(/Required clipboard packages for linux-x64/);
    } finally {
      restoreMinimalDist(createdDist);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  itOnUnix('dereferences safe Node.js runtime symlinks', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

    try {
      const archive = packageFakeStandalone(tmpDir, {
        withSafeNodeSymlink: true,
      });
      const installRoot = path.join(tmpDir, 'install');
      runUnixInstaller(archive, installRoot, path.join(tmpDir, 'home'));

      const npmShim = path.join(
        installRoot,
        'lib',
        'qwen-code',
        'node',
        'bin',
        'npm',
      );
      expect(existsSync(npmShim)).toBe(true);
      expect(lstatSync(npmShim).isSymbolicLink()).toBe(false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  itOnUnix('rejects Node.js runtime symlinks that escape the archive', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

    try {
      expect(() =>
        execFileSync(
          'node',
          [
            'scripts/create-standalone-package.js',
            '--target',
            'linux-x64',
            '--node-archive',
            createFakeNodeArchive(tmpDir, {
              withEscapingNodeSymlink: true,
            }),
            '--out-dir',
            path.join(tmpDir, 'out'),
            '--version',
            '0.0.0-test',
          ],
          { stdio: 'pipe' },
        ),
      ).toThrow(/symlink escapes the archive/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  itOnUnix('rejects Node.js runtime symlink cycles', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

    try {
      expect(() =>
        execFileSync(
          'node',
          [
            'scripts/create-standalone-package.js',
            '--target',
            'linux-x64',
            '--node-archive',
            createFakeNodeArchive(tmpDir, {
              withNodeSymlinkCycle: true,
            }),
            '--out-dir',
            path.join(tmpDir, 'out'),
            '--version',
            '0.0.0-test',
          ],
          { stdio: 'pipe' },
        ),
      ).toThrow(/symlink cycle/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  // 【補足】dist/ に許可リスト外のファイル（デバッグ用キャッシュ等）があれば、誤って配布しないよう失敗する。
  itWithZip('rejects unexpected dist assets', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

    try {
      writeFileSync('dist/debug-cache.tmp', 'debug\n');

      expect(() =>
        execFileSync(
          'node',
          [
            'scripts/create-standalone-package.js',
            '--target',
            'win-x64',
            '--node-archive',
            createFakeWindowsNodeArchive(tmpDir),
            '--out-dir',
            path.join(tmpDir, 'out'),
            '--version',
            '0.0.0-test',
          ],
          { stdio: 'pipe' },
        ),
      ).toThrow(/Unexpected dist asset/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  // 【補足】GitHub Actions のリリースワークフロー（release.yml）とステップスクリプト、OSS 同期
  // ワークフロー（sync-release-to-oss.yml）の配線を固定する。yaml の parse() で構造的に確認する箇所もある。
  // AGENTS.md にある通り、ワークフローを変更したらこのテストも更新が必要。
  it('syncs standalone and hosted installation assets during release', () => {
    const releaseWorkflow = readScript('.github/workflows/release.yml');
    const releaseStepScript = readScript('.github/scripts/run-release-step.sh');
    const ossWorkflow = readScript('.github/workflows/sync-release-to-oss.yml');

    // The step script builds standalone archives, verifies them, and creates
    // the GitHub Release; release.yml keeps only the env wiring.
    //
    // 日本語
    // ステップスクリプトがスタンドアロンアーカイブのビルド・検証・GitHub Release の作成を行い、
    // release.yml は環境変数の配線だけを持つ。
    expect(releaseStepScript).toContain(
      'npm run package:standalone:release --',
    );
    expect(releaseWorkflow).toContain(
      'QWEN_STANDALONE_REQUIRE_AUDIO_CAPTURE_PREBUILD',
    );
    // Pin the gate structurally on the step that actually runs the packager:
    // build-standalone-release.js spawns it with no env override, so the value
    // reaches create-standalone-package.js only from this step's env. A
    // whole-file substring stays green when the line is commented out or moved
    // into a neighbouring step's env, and the gate then silently reverts to
    // warn-and-degrade. The value stays the conditional expression because the
    // publish job also runs on forks, where the gate is deliberately off.
    //
    // 日本語
    // ゲートは「実際に梱包処理を実行するステップ」に対して構造的に固定する: build-standalone-release.js は
    // 環境変数を上書きせずに梱包処理を起動するので、値は create-standalone-package.js にこのステップの env
    // からしか届かない。ファイル全体の部分文字列一致だと、その行がコメントアウトされたり隣のステップの env
    // に移動したりしても緑のままで、ゲートは黙って「警告して機能を落とす」動作に戻ってしまう。値が
    // 条件式のままなのは、publish ジョブはフォーク上でも動き、そこでは意図的にゲートを OFF にするため。
    const archiveStep = parse(releaseWorkflow).jobs.publish.steps.find(
      (step) => step.name === 'Build Standalone Archives',
    );
    expect(archiveStep?.env?.QWEN_STANDALONE_REQUIRE_NODE_PTY_PREBUILD).toBe(
      "${{ github.repository == 'QwenLM/qwen-code' && '1' || '' }}",
    );
    expect(releaseStepScript).toContain(
      'npm run verify:installation-release -- --dir dist/standalone',
    );
    // Pin the operator, not just the variable name: these two sites are the
    // build-time decision, and an assertion that accepts either comparison
    // lets the flavor's default polarity flip without the suite noticing.
    //
    // 日本語
    // 変数名だけでなく比較演算子まで固定する: この 2 箇所がビルド時の判定であり、どちらの比較でも
    // 通る検査だと、フレーバーの既定の向きが反転してもテストが気付かない。
    expect(releaseWorkflow).toContain(
      "vars.OPENTUI_PREVIEW_RELEASE_ENABLED == 'true'",
    );
    expect(releaseStepScript).toContain(
      '[[ "${OPENTUI_PREVIEW_RELEASE_ENABLED}" == "true" ]]',
    );
    expect(releaseStepScript).toContain('--include-opentui-preview');
    expect(releaseWorkflow).not.toContain('package:installation-assets');
    expect(releaseWorkflow).not.toContain('verify_node_checksum()');
    expect(releaseWorkflow).not.toContain('download_node()');
    expect(releaseStepScript).toContain('dist/standalone/qwen-code-*');
    expect(releaseStepScript).toContain('dist/standalone/SHA256SUMS');
    // OSS upload logic must not remain in release.yml
    // OSS へのアップロード処理は release.yml に残っていてはいけない
    expect(releaseWorkflow).not.toContain('secrets.ALIYUN_OSS_ACCESS_KEY_ID');
    expect(releaseWorkflow).not.toContain(
      'node scripts/upload-aliyun-oss-assets.js',
    );
    expect(releaseWorkflow).not.toContain('package:hosted-installation');

    // sync-release-to-oss.yml handles OSS sync triggered by release publish;
    // its job guard is pinned exactly in release-sdk-workflow.test.js.
    //
    // 日本語
    // OSS 同期は、リリース公開をトリガーとする sync-release-to-oss.yml が担当する。
    // そのジョブの実行条件は release-sdk-workflow.test.js で厳密に固定している。
    expect(ossWorkflow).toContain(
      'npm run package:hosted-installation -- --out-dir dist/installation',
    );
    expect(ossWorkflow).toContain('--list-release-asset-paths');
    expect(ossWorkflow).toContain(
      'npm run verify:installation-release -- --dir dist/standalone',
    );
    expect(ossWorkflow).toContain('if [ -f pnpm-lock.yaml ]');
    expect(ossWorkflow).toContain('corepack pnpm install --frozen-lockfile');
    expect(ossWorkflow).toContain('npm ci --no-audit --progress=false');
    // The sync workflow can be re-dispatched for any tag, and its steps come
    // from the default branch while the checkout and the assets come from that
    // tag, so it derives the flavor from the archives the release actually
    // shipped. A repository variable describes the default branch instead, and
    // asking a pre-flavor tag for preview archives fails the sync.
    //
    // 日本語
    // 同期ワークフローは任意のタグに対して再実行でき、ステップ定義はデフォルトブランチから、
    // チェックアウトと成果物はそのタグから来る。そのため、フレーバーは実際にリリースされた
    // アーカイブから導出する。リポジトリ変数はデフォルトブランチの状態を表すので、フレーバー導入前の
    // タグに preview アーカイブを要求すると同期が失敗してしまう。
    expect(ossWorkflow).not.toContain('vars.OPENTUI_PREVIEW_RELEASE_ENABLED');
    expect(ossWorkflow).toContain('dist/standalone/*-opentui-preview.*');
    expect(ossWorkflow).toContain('steps.flavor.outputs.preview_args');
    expect(ossWorkflow).toContain('--include-opentui-preview');
    expect(ossWorkflow).toContain('secrets.ALIYUN_OSS_ACCESS_KEY_ID');
    expect(ossWorkflow).toContain('secrets.ALIYUN_OSS_ACCESS_KEY_SECRET');
    expect(ossWorkflow).toContain('vars.ALIYUN_OSS_BUCKET');
    expect(ossWorkflow).toContain('vars.ALIYUN_OSS_ENDPOINT');
    expect(ossWorkflow).toContain('vars.OSSUTIL_URL');
    expect(ossWorkflow).toContain('vars.OSSUTIL_SHA256');
    expect(ossWorkflow).not.toContain('sudo install');
    expect(ossWorkflow).toContain('${HOME}/.local/bin/ossutil');
    expect(ossWorkflow).toContain('${GITHUB_PATH}');
    expect(existsSync('scripts/upload-aliyun-oss-assets.js')).toBe(true);
    expect(ossWorkflow).toContain('node scripts/upload-aliyun-oss-assets.js');
    expect(ossWorkflow.match(/upload_asset\(\)/g) || []).toHaveLength(0);
    expect(ossWorkflow).toContain('releases/qwen-code/${RELEASE_TAG}');
    expect(ossWorkflow).toContain('releases/qwen-code/latest');
    expect(ossWorkflow).not.toContain(
      'upload_release_assets "releases/qwen-code/latest"',
    );

    const syncStepIndex = ossWorkflow.indexOf(
      "- name: 'Sync Release Assets to Aliyun OSS'",
    );
    const packageHostedStepIndex = ossWorkflow.indexOf(
      "- name: 'Package Hosted Installation Assets'",
    );
    const verifyStepIndex = ossWorkflow.indexOf(
      "- name: 'Verify Aliyun OSS Release Assets'",
    );
    const publishLatestStepIndex = ossWorkflow.indexOf(
      "- name: 'Publish Aliyun OSS Latest VERSION'",
    );
    const syncHostedStepIndex = ossWorkflow.indexOf(
      "- name: 'Sync Hosted Installation Assets to Aliyun OSS'",
    );
    const verifyHostedStepIndex = ossWorkflow.indexOf(
      "- name: 'Verify Aliyun OSS Hosted Installation Assets'",
    );
    expect(syncStepIndex).toBeGreaterThanOrEqual(0);
    expect(packageHostedStepIndex).toBeGreaterThanOrEqual(0);
    expect(verifyStepIndex).toBeGreaterThan(syncStepIndex);
    expect(syncHostedStepIndex).toBeGreaterThan(verifyStepIndex);
    expect(verifyHostedStepIndex).toBeGreaterThan(syncHostedStepIndex);
    // Latest VERSION pointer must flip only after every release asset and
    // hosted installer object is uploaded and verified.
    //
    // 日本語
    // 最新版を指す VERSION ポインタは、すべてのリリース資産とホスティング用インストーラーの
    // アップロード・検証が終わった後でだけ切り替えなければならない（途中状態を公開しないため）。
    expect(publishLatestStepIndex).toBeGreaterThan(verifyHostedStepIndex);
    expect(ossWorkflow.slice(syncStepIndex, verifyStepIndex)).not.toContain(
      'releases/qwen-code/latest/VERSION',
    );
    expect(ossWorkflow.slice(publishLatestStepIndex)).toContain(
      'releases/qwen-code/latest/VERSION',
    );
    const syncStep = ossWorkflow.slice(syncStepIndex, verifyStepIndex);
    expect(syncStep).not.toContain('dist/installation/');
    expect(syncStep).not.toContain('installation/install-qwen-standalone.sh');
    const syncHostedStep = ossWorkflow.slice(
      syncHostedStepIndex,
      verifyHostedStepIndex,
    );
    expect(syncHostedStep).toContain(
      'dist/installation/install-qwen-standalone.sh',
    );
    expect(syncHostedStep).toContain(
      'dist/installation/install-qwen-standalone.bat',
    );
    expect(syncHostedStep).toContain(
      'dist/installation/install-qwen-standalone.ps1',
    );
    expect(syncHostedStep).toContain(
      'dist/installation/uninstall-qwen-standalone.sh',
    );
    expect(syncHostedStep).toContain(
      'dist/installation/uninstall-qwen-standalone.ps1',
    );
    expect(syncHostedStep).toContain('--prefix "installation/${RELEASE_TAG}"');
    expect(syncHostedStep).toContain('--prefix "installation"');
    expect(syncHostedStep).toContain(
      'dist/installation/install-qwen-standalone.sh',
    );
    const uploadScript = readScript('scripts/upload-aliyun-oss-assets.js');
    expect(uploadScript).toContain("'--acl'");
    expect(uploadScript).toContain("'public-read'");
    expect(ossWorkflow).toContain(
      'curl -fsSL --connect-timeout 15 --max-time 300 "${OSSUTIL_URL}"',
    );
    expect(ossWorkflow).toContain(
      'npm run verify:installation-release -- --base-url "${ALIYUN_OSS_PUBLIC_BASE_URL}/releases/qwen-code/${RELEASE_TAG}"',
    );
    expect(ossWorkflow).toContain(
      'latest_version="$(curl -fsSL --connect-timeout 15 --max-time 300 "${ALIYUN_OSS_PUBLIC_BASE_URL}/releases/qwen-code/latest/VERSION" | tr -d',
    );
    expect(ossWorkflow).not.toContain(
      'npm run verify:installation-release -- --base-url "${ALIYUN_OSS_PUBLIC_BASE_URL}/releases/qwen-code/latest"',
    );
    const verifyStep = ossWorkflow.slice(verifyStepIndex, syncHostedStepIndex);
    expect(verifyStep).not.toContain('hosted_tmp_dir');
    const verifyHostedStep = ossWorkflow.slice(verifyHostedStepIndex);
    expect(ossWorkflow).toContain('hosted_tmp_dir="$(mktemp -d)"');
    expect(verifyHostedStep).toContain(
      'url="${ALIYUN_OSS_PUBLIC_BASE_URL}/installation/${RELEASE_TAG}/${asset}"',
    );
    expect(verifyHostedStep).toContain(
      'global_url="${ALIYUN_OSS_PUBLIC_BASE_URL}/installation/${asset}"',
    );
    expect(verifyHostedStep).toContain(
      'curl -fsSL --connect-timeout 15 --max-time 300 "${url}"',
    );
    expect(verifyHostedStep).toContain(
      'curl -fsSL --connect-timeout 15 --max-time 300 "${global_url}"',
    );
    expect(ossWorkflow).toContain(
      'cmp -s "dist/installation/SHA256SUMS" "${hosted_tmp_dir}/versioned/SHA256SUMS"',
    );
    expect(ossWorkflow).toContain(
      'cmp -s "dist/installation/SHA256SUMS" "${hosted_tmp_dir}/global/SHA256SUMS"',
    );
    expect(ossWorkflow).toContain(
      '(cd "${hosted_tmp_dir}/versioned" && sha256sum -c SHA256SUMS)',
    );
    expect(ossWorkflow).toContain(
      '(cd "${hosted_tmp_dir}/global" && sha256sum -c SHA256SUMS)',
    );
  });

  // 【補足】安定版（prerelease でない v* タグ）の CLI リリース後に VSCode 拡張も自動公開される設定を確認する。
  it('automatically publishes the VSCode companion after stable CLI releases', () => {
    const workflow = readScript(
      '.github/workflows/release-vscode-companion.yml',
    );

    expect(workflow).toContain("release:\n    types: ['published']");
    expect(workflow).toContain('workflow_dispatch:');
    expect(workflow).toContain("github.event_name != 'release'");
    expect(workflow).toContain(
      "startsWith(github.event.release.tag_name, 'v')",
    );
    expect(workflow).toContain('github.event.release.prerelease == false');
    expect(
      workflow.match(
        /github\.event\.release\.tag_name \|\| github\.event\.inputs\.ref \|\| github\.sha/g,
      ) || [],
    ).toHaveLength(3);
  });

  it('does not whitelist internal planning documents in gitignore', () => {
    const gitignore = readScript('.gitignore');

    expect(gitignore).not.toContain('!.qwen/design/');
    expect(gitignore).not.toContain('!.qwen/e2e-tests/');
  });

  // 【補足】INSTALLATION_GUIDE.md に、スタンドアロン版のネイティブモジュール対応状況などの
  // 説明が記載されていることを確認する（ドキュメントと実装の乖離防止）。
  it('documents optional native module parity for standalone installs', () => {
    const guide = readScript('scripts/installation/INSTALLATION_GUIDE.md');

    expect(guide).toContain('Optional Native Modules');
    expect(guide).toContain('package:hosted-installation');
    expect(guide).toContain('installation/install-qwen-standalone.sh');
    expect(guide).toContain('installation/install-qwen-standalone.bat');
    expect(guide).toContain('installation/install-qwen-standalone.ps1');
    expect(guide).toContain('installation/uninstall-qwen-standalone.sh');
    expect(guide).toContain('installation/uninstall-qwen-standalone.ps1');
    expect(guide).toContain('ALIYUN_OSS_ACCESS_KEY_ID');
    expect(guide).toContain('ALIYUN_OSS_ACCESS_KEY_SECRET');
    expect(guide).toContain('ALIYUN_OSS_BUCKET');
    expect(guide).toContain('ALIYUN_OSS_ENDPOINT');
    expect(guide).toContain('hosted entrypoint');
    expect(guide).toContain('node-pty');
    expect(guide).toContain('clipboard');
    // The archives ship the node-pty wrapper plus the target prebuild, and the
    // guide has to say so instead of sending PTY users to an npm install. Bare
    // 'linux-arm64' also occurs in the release-artifact list, so pin the
    // sentence that names it as a covered PTY target (#11872).
    //
    // 日本語
    // アーカイブには node-pty のラッパーとターゲット用 prebuild が同梱されているので、ガイドは
    // PTY 利用者に npm インストールを勧めるのではなく、そう明記しなければならない。単なる
    // 'linux-arm64' はリリース成果物の一覧にも出てくるため、PTY 対応ターゲットとして挙げている文そのものを固定する（#11872）。
    expect(guide).toContain('@lydell/node-pty');
    const flattenedGuide = guide.replace(/\s+/g, ' ');
    expect(flattenedGuide).toContain(
      '`darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64` and `win-x64`',
    );
    expect(flattenedGuide).not.toContain('package is published yet');
    expect(guide).not.toContain(
      'do not currently install every npm optional native module',
    );
  });

  // 【補足】アンインストーラーが「インストーラーが作ったものだけ」を消し、ユーザー設定は残す
  // （QWEN_UNINSTALL_PURGE 指定時のみ削除）ことをソースで確認する。
  it('provides standalone uninstall scripts that clean install-owned files only', () => {
    const uninstallShellSource = readScript(
      'scripts/installation/uninstall-qwen-standalone.sh',
    );
    const uninstallPowerShellSource = readScript(
      'scripts/installation/uninstall-qwen-standalone.ps1',
    );

    expect(uninstallShellSource).toContain('is_qwen_standalone_install_dir');
    expect(uninstallShellSource).toContain('remove_shell_path_entry');
    expect(uninstallShellSource).toContain('shell_quote');
    expect(uninstallShellSource).toContain('quoted_qwen_bin');
    expect(uninstallShellSource).toContain('QWEN_UNINSTALL_PURGE');
    expect(uninstallShellSource).toContain('Preserving');
    expect(uninstallShellSource).toContain('source.json');

    expect(uninstallPowerShellSource).toContain(
      'Test-QwenStandaloneInstallDir',
    );
    expect(uninstallPowerShellSource).toContain(
      'Remove-PathEntryFromAllScopes',
    );
    expect(uninstallPowerShellSource).toContain('Remove-CurrentCmdPathShim');
    expect(uninstallPowerShellSource).toContain(
      'Remove-RecordedCurrentCmdPathShim',
    );
    expect(uninstallPowerShellSource).toContain('current-cmd-shim.txt');
    expect(uninstallPowerShellSource).toContain(
      'Qwen Code current-session shim',
    );
    expect(uninstallPowerShellSource).toContain('QWEN_UNINSTALL_PURGE');
    expect(uninstallPowerShellSource).toContain('Preserving');
    expect(uninstallPowerShellSource).toMatch(
      /if \(\$installWasManaged\) \{\n\s+Remove-CurrentCmdPathShim\n\s+Remove-Item/,
    );
    expect(uninstallPowerShellSource).not.toMatch(
      /\$installWasManaged = Test-QwenStandaloneInstallDir[^\n]*\n\nRemove-CurrentCmdPathShim\n\nif \(\$installWasManaged\)/,
    );
  });
});

// 【補足】verify-installation-release.js の isPrivateOrReservedHost() の単体テスト。
// --base-url に指定されたホストがループバック・プライベート・リンクローカル・クラウドメタデータ
// などの内部アドレスなら true を返し、検証時の SSRF を防ぐ。IPv6 の各種表記も網羅的に確認する。
describe('isPrivateOrReservedHost', () => {
  it('rejects empty hostname', async () => {
    const { isPrivateOrReservedHost } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(isPrivateOrReservedHost('')).toBe(true);
  });

  it('rejects localhost variants', async () => {
    const { isPrivateOrReservedHost } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(isPrivateOrReservedHost('localhost')).toBe(true);
    expect(isPrivateOrReservedHost('sub.localhost')).toBe(true);
    expect(isPrivateOrReservedHost('localhost.')).toBe(true);
    expect(isPrivateOrReservedHost('sub.localhost.')).toBe(true);
    expect(isPrivateOrReservedHost('LOCALHOST')).toBe(true);
  });

  it('rejects private IPv4 addresses', async () => {
    const { isPrivateOrReservedHost } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(isPrivateOrReservedHost('127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedHost('10.0.0.1')).toBe(true);
    expect(isPrivateOrReservedHost('192.168.1.1')).toBe(true);
    expect(isPrivateOrReservedHost('172.16.0.1')).toBe(true);
    expect(isPrivateOrReservedHost('169.254.1.1')).toBe(true);
  });

  it('rejects IPv6 loopback and link-local', async () => {
    const { isPrivateOrReservedHost } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(isPrivateOrReservedHost('::1')).toBe(true);
    expect(isPrivateOrReservedHost('[::1]')).toBe(true);
    expect(isPrivateOrReservedHost('fe80::1')).toBe(true);
  });

  it('rejects IPv4-mapped IPv6 addresses (2-part hex)', async () => {
    const { isPrivateOrReservedHost } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(isPrivateOrReservedHost('::ffff:7f00:1')).toBe(true);
    expect(isPrivateOrReservedHost('::ffff:a00:1')).toBe(true);
  });

  it('rejects IPv4-mapped IPv6 addresses (3-part hex from Node normalization)', async () => {
    const { isPrivateOrReservedHost } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(isPrivateOrReservedHost('::ffff:0:7f00:1')).toBe(true);
    expect(isPrivateOrReservedHost('::ffff:0:a00:1')).toBe(true);
    expect(isPrivateOrReservedHost('::ffff:0:c0a8:101')).toBe(true);
  });

  it('does not collapse nonzero 3-part IPv4-mapped IPv6 prefixes', async () => {
    const { isPrivateOrReservedHost } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(isPrivateOrReservedHost('::ffff:abcd:7f00:1')).toBe(false);
  });

  it('blocks IPv4-compatible IPv6 addresses (deprecated but parseable)', async () => {
    const { isPrivateOrReservedHost } = await import(
      installationReleaseVerificationScriptUrl
    );
    // ::7f00:1 → 127.0.0.1 (loopback)
    // ::7f00:1 → 127.0.0.1（ループバック）
    expect(isPrivateOrReservedHost('::7f00:1')).toBe(true);
    // ::a9fe:a9fe → 169.254.169.254 (cloud metadata)
    // ::a9fe:a9fe → 169.254.169.254（クラウドのメタデータサービス）
    expect(isPrivateOrReservedHost('::a9fe:a9fe')).toBe(true);
    // ::a00:1 → 10.0.0.1 (private)
    // ::a00:1 → 10.0.0.1（プライベート）
    expect(isPrivateOrReservedHost('::a00:1')).toBe(true);
    // ::c0a8:101 → 192.168.1.1 (private)
    // ::c0a8:101 → 192.168.1.1（プライベート）
    expect(isPrivateOrReservedHost('::c0a8:101')).toBe(true);
  });

  it('allows public IP addresses', async () => {
    const { isPrivateOrReservedHost } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(isPrivateOrReservedHost('8.8.8.8')).toBe(false);
    expect(isPrivateOrReservedHost('142.250.80.46')).toBe(false);
    expect(isPrivateOrReservedHost('example.com')).toBe(false);
    expect(isPrivateOrReservedHost('example.com.')).toBe(false);
    // Public IPv6
    // 公開 IPv6 アドレス
    expect(isPrivateOrReservedHost('2607:f8b0:4004:800::200e')).toBe(false);
  });

  it('does not flag decimal or octal encoded IPs (URL API normalizes them before reaching the helper)', async () => {
    const { isPrivateOrReservedHost } = await import(
      installationReleaseVerificationScriptUrl
    );
    // Decimal-encoded 127.0.0.1 — not 4 dotted parts, so parseIpv4Octets
    // returns null and the value is treated as a non-IP hostname (safe).
    //
    // 日本語
    // 10 進表記の 127.0.0.1 — ドット区切り 4 部ではないので parseIpv4Octets は null を返し、
    // IP ではないホスト名として扱われる（安全）。
    expect(isPrivateOrReservedHost('2130706433')).toBe(false);
    // Octal-encoded 127.0.0.1 — parsed as dotted quad but leading zeros
    // are interpreted as decimal by Number(), so 0177 → 177 (not 127).
    // The resulting IP 177.0.0.1 is public, so this returns false.
    // Node's URL API normalizes these before they reach isPrivateOrReservedHost.
    //
    // 日本語
    // 8 進表記の 127.0.0.1 — ドット区切り 4 部として解析されるが、Number() は先頭ゼロを
    // 10 進として解釈するので 0177 → 177（127 ではない）。結果の 177.0.0.1 は公開アドレスなので false。
    // Node の URL API は、これらを isPrivateOrReservedHost に渡す前に正規化する。
    expect(isPrivateOrReservedHost('0177.0.0.1')).toBe(false);
  });

  it('handles IPv6 zone IDs and empty brackets', async () => {
    const { isPrivateOrReservedHost } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(isPrivateOrReservedHost('[]')).toBe(true);
    // Node's URL API rejects URLs with IPv6 zone IDs as invalid, so this
    // value would not normally reach isPrivateOrReservedHost. If it arrives
    // raw, fe80::1%25eth0 contains ':' and is parsed as IPv6 link-local.
    //
    // 日本語
    // Node の URL API は IPv6 のゾーン ID 付き URL を不正として拒否するので、この値は通常
    // isPrivateOrReservedHost まで届かない。生のまま届いた場合、fe80::1%25eth0 は「:」を含むので
    // IPv6 のリンクローカルとして解析される。
    expect(isPrivateOrReservedHost('fe80::1%25eth0')).toBe(true);
  });
});

// 【補足】ログ出力用に URL から認証情報（user:pass@、クエリ、フラグメント）を取り除く
// redactUrlForLog() のテスト。トークン付き URL がログに漏れるのを防ぐ。
describe('redactUrlForLog', () => {
  it('strips username and password from URLs', async () => {
    const { redactUrlForLog } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(redactUrlForLog('https://user:pass@example.com/path')).toBe(
      'https://example.com/path',
    );
  });

  it('strips query parameters to prevent credential leakage', async () => {
    const { redactUrlForLog } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(
      redactUrlForLog(
        'https://example.com/path?X-Amz-Signature=secret&token=abc',
      ),
    ).toBe('https://example.com/path');
  });

  it('strips URL fragments to prevent credential leakage', async () => {
    const { redactUrlForLog } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(
      redactUrlForLog('https://example.com/path#access_token=secret'),
    ).toBe('https://example.com/path');
  });

  it('redacts malformed URLs containing @, ?, or #', async () => {
    const { redactUrlForLog } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(redactUrlForLog('not-a-url@with-creds')).toBe('<redacted URL>');
    expect(redactUrlForLog('not-a-url?with-query')).toBe('<redacted URL>');
    expect(redactUrlForLog('not-a-url#with-fragment')).toBe('<redacted URL>');
  });

  it('passes through safe non-URL strings', async () => {
    const { redactUrlForLog } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(redactUrlForLog('just-a-string')).toBe('just-a-string');
  });
});

// 【補足】install-qwen-standalone.sh / uninstall-qwen-standalone.sh を bash で実際に実行する E2E。
// HOME と QWEN_INSTALL_ROOT を一時ディレクトリに向けて実環境を汚さない。curl / uname / node / npm は
// 一時ディレクトリの偽コマンド（fakeBin）を PATH の先頭に置いて差し替え、ネットワークに出ずに
// ミラー切り替えやフォールバックの分岐を再現する。
describe('Linux/macOS installer end-to-end', () => {
  // 【補足】ローカルの偽アーカイブを --archive で渡し、チェックサム検証付きでインストールできること、
  // インストールされた qwen が実際に起動してバージョンを返すことを確認する。
  itOnUnix(
    'installs a local standalone archive with checksum verification',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');
        const output = runUnixInstaller(archive, installRoot, home).toString();

        expect(existsSync(path.join(installRoot, 'bin', 'qwen'))).toBe(true);
        expect(
          existsSync(
            path.join(installRoot, 'lib', 'qwen-code', 'node', 'bin', 'node'),
          ),
        ).toBe(true);
        expect(readScript(path.join(home, '.qwen', 'source.json'))).toContain(
          '"source": "smoke"',
        );

        const version = execFileSync(path.join(installRoot, 'bin', 'qwen'), [
          '--version',
        ])
          .toString()
          .trim();
        expect(version).toBe('0.0.0-smoke');
        expect(output).toContain('Installing Qwen Code version: latest');
        expect(output).toContain('installed successfully, to start:');
        expect(output).toContain('0.0.0-smoke');
        expect(output).toContain('cd <project>');
        expect(output).toContain('github.com/QwenLM/qwen-code');
        expect(output).not.toContain('rm -rf');
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        restoreMinimalDist(createdDist);
      }
    },
  );

  // 【補足】Aliyun ミラーで latest を指定した場合、まず latest/VERSION を 1 回取得して具体的な
  // バージョンに解決し、そのバージョンのパスからアーカイブを取得する（latest/ 直下からは取らない）ことを
  // 偽 curl のアクセスログで確認する。末尾の 15000 はこのテストのタイムアウト（ミリ秒）。
  itOnUnix(
    'resolves Aliyun latest through a single VERSION pointer before downloading archives',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const checksumFile = path.join(path.dirname(archive), 'SHA256SUMS');
        const fakeBin = path.join(tmpDir, 'bin');
        const curlLog = path.join(tmpDir, 'curl-urls.log');
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');

        mkdirSync(fakeBin, { recursive: true });
        writeFileSync(
          path.join(fakeBin, 'uname'),
          [
            '#!/usr/bin/env sh',
            'case "$1" in',
            '  -s) echo Linux ;;',
            '  -m) echo x86_64 ;;',
            '  *) /usr/bin/uname "$@" ;;',
            'esac',
            '',
          ].join('\n'),
        );
        writeFileSync(
          path.join(fakeBin, 'curl'),
          [
            '#!/usr/bin/env sh',
            'url=',
            'dest=',
            'while [ "$#" -gt 0 ]; do',
            '  case "$1" in',
            '    -o) shift; dest="$1" ;;',
            '    http*) url="$1" ;;',
            '  esac',
            '  shift',
            'done',
            'printf "%s\\n" "$url" >> "$QWEN_FAKE_CURL_LOG"',
            'case "$url" in',
            '  */releases/qwen-code/latest/VERSION)',
            '    if [ -n "$dest" ]; then',
            '      printf "v0.0.0-smoke\\n" > "$dest"',
            '    else',
            '      printf "v0.0.0-smoke\\n"',
            '    fi ;;',
            '  */releases/qwen-code/v0.0.0-smoke/qwen-code-linux-x64.tar.gz)',
            '    cp "$QWEN_FAKE_ARCHIVE" "$dest" ;;',
            '  */releases/qwen-code/v0.0.0-smoke/SHA256SUMS)',
            '    cp "$QWEN_FAKE_SHA256SUMS" "$dest" ;;',
            '  *)',
            '    echo "unexpected url: $url" >&2',
            '    exit 22 ;;',
            'esac',
            '',
          ].join('\n'),
        );
        chmodSync(path.join(fakeBin, 'uname'), 0o755);
        chmodSync(path.join(fakeBin, 'curl'), 0o755);

        const output = execFileSync(
          'bash',
          [
            'scripts/installation/install-qwen-standalone.sh',
            '--method',
            'standalone',
            '--mirror',
            'aliyun',
            '--source',
            'smoke',
          ],
          {
            env: {
              ...process.env,
              HOME: home,
              PATH: `${fakeBin}:${process.env.PATH}`,
              QWEN_FAKE_ARCHIVE: archive,
              QWEN_FAKE_SHA256SUMS: checksumFile,
              QWEN_FAKE_CURL_LOG: curlLog,
              QWEN_INSTALL_ROOT: installRoot,
            },
            stdio: 'pipe',
          },
        ).toString();

        const curlUrls = readScript(curlLog);
        expect(curlUrls).toContain('/releases/qwen-code/latest/VERSION');
        expect(curlUrls).toContain(
          '/releases/qwen-code/v0.0.0-smoke/qwen-code-linux-x64.tar.gz',
        );
        expect(curlUrls).toContain(
          '/releases/qwen-code/v0.0.0-smoke/SHA256SUMS',
        );
        expect(curlUrls).not.toContain(
          '/releases/qwen-code/latest/qwen-code-linux-x64.tar.gz',
        );
        expect(output).toContain('Downloading qwen-code-linux-x64.tar.gz');
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        restoreMinimalDist(createdDist);
      }
    },
    15000,
  );

  // 【補足】自動選択された Aliyun ミラーにアーカイブが無い場合、npm へ行く前に GitHub ミラーを試すことを確認する。
  itOnUnix(
    'tries GitHub before npm when auto-selected Aliyun archive is unavailable',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const checksumFile = path.join(path.dirname(archive), 'SHA256SUMS');
        const fakeBin = path.join(tmpDir, 'bin');
        const curlLog = path.join(tmpDir, 'curl-urls.log');
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');

        mkdirSync(fakeBin, { recursive: true });
        writeFileSync(
          path.join(fakeBin, 'uname'),
          [
            '#!/usr/bin/env sh',
            'case "$1" in',
            '  -s) echo Linux ;;',
            '  -m) echo x86_64 ;;',
            '  *) /usr/bin/uname "$@" ;;',
            'esac',
            '',
          ].join('\n'),
        );
        writeFileSync(
          path.join(fakeBin, 'curl'),
          [
            '#!/usr/bin/env sh',
            'url=',
            'dest=',
            'is_head=0',
            'while [ "$#" -gt 0 ]; do',
            '  case "$1" in',
            '    -o) shift; dest="$1" ;;',
            '    -*) case "$1" in *I*) is_head=1 ;; esac ;;',
            '    http*) url="$1" ;;',
            '  esac',
            '  shift',
            'done',
            'printf "%s\\n" "$url" >> "$QWEN_FAKE_CURL_LOG"',
            'if [ "$is_head" = "1" ]; then',
            '  case "$url" in',
            '    */releases/qwen-code/latest/VERSION)',
            '      exit 0 ;;',
            '    */releases/latest/download/SHA256SUMS)',
            '      exit 22 ;;',
            '    */releases/qwen-code/v0.0.0-smoke/qwen-code-linux-x64.tar.gz)',
            '      exit 22 ;;',
            '    */releases/download/v0.0.0-smoke/qwen-code-linux-x64.tar.gz)',
            '      exit 0 ;;',
            '    *)',
            '      echo "unexpected HEAD url: $url" >&2',
            '      exit 22 ;;',
            '  esac',
            'fi',
            'case "$url" in',
            '  */releases/qwen-code/latest/VERSION)',
            '    printf "v0.0.0-smoke\\n" ;;',
            '  */releases/download/v0.0.0-smoke/qwen-code-linux-x64.tar.gz)',
            '    cp "$QWEN_FAKE_ARCHIVE" "$dest" ;;',
            '  */releases/download/v0.0.0-smoke/SHA256SUMS)',
            '    cp "$QWEN_FAKE_SHA256SUMS" "$dest" ;;',
            '  *)',
            '    echo "unexpected url: $url" >&2',
            '    exit 22 ;;',
            'esac',
            '',
          ].join('\n'),
        );
        chmodSync(path.join(fakeBin, 'uname'), 0o755);
        chmodSync(path.join(fakeBin, 'curl'), 0o755);

        const output = execFileSync(
          'bash',
          [
            'scripts/installation/install-qwen-standalone.sh',
            '--method',
            'detect',
            '--mirror',
            'auto',
            '--source',
            'smoke',
          ],
          {
            env: {
              ...process.env,
              HOME: home,
              PATH: `${fakeBin}:${process.env.PATH}`,
              QWEN_FAKE_ARCHIVE: archive,
              QWEN_FAKE_SHA256SUMS: checksumFile,
              QWEN_FAKE_CURL_LOG: curlLog,
              QWEN_INSTALL_ROOT: installRoot,
            },
            stdio: 'pipe',
          },
        ).toString();

        const curlUrls = readScript(curlLog);
        expect(curlUrls).toContain('/releases/qwen-code/latest/VERSION');
        expect(curlUrls).toContain(
          '/releases/qwen-code/v0.0.0-smoke/qwen-code-linux-x64.tar.gz',
        );
        expect(curlUrls).toContain(
          '/releases/download/v0.0.0-smoke/qwen-code-linux-x64.tar.gz',
        );
        expect(curlUrls).toContain(
          '/releases/download/v0.0.0-smoke/SHA256SUMS',
        );
        expect(output).toContain(
          'Aliyun standalone archive not found; retrying GitHub mirror.',
        );
        expect(output).toContain('Downloading qwen-code-linux-x64.tar.gz');
        expect(output).not.toContain('Falling back to npm installation');
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        restoreMinimalDist(createdDist);
      }
    },
    15000,
  );

  // 【補足】以下はアンインストールと、シェル rc ファイル（~/.bashrc 等）の PATH ブロック管理の E2E。
  // インストーラーが書いた「# Qwen Code PATH block begin/end」で囲まれた部分だけを扱い、
  // ユーザーが書いた行は残すことを確認する。
  itOnUnix('uninstalls standalone files while preserving user config', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-uninstall-test-'));

    try {
      const archive = packageFakeStandalone(tmpDir);
      const installRoot = path.join(tmpDir, 'install');
      const home = path.join(tmpDir, 'home');
      runUnixInstaller(archive, installRoot, home);

      const rcFile = path.join(home, '.zshrc');
      writeFileSync(
        rcFile,
        [
          'before',
          '# Qwen Code PATH block begin',
          `export PATH='${installRoot}/bin':$PATH`,
          '# Qwen Code PATH block end',
          'after',
        ].join('\n') + '\n',
      );
      const qwenDir = path.join(home, '.qwen');
      const sourceJson = path.join(qwenDir, 'source.json');
      const settingsJson = path.join(qwenDir, 'settings.json');
      writeFileSync(settingsJson, '{"theme":"dark"}\n');

      runUnixUninstaller(installRoot, home);

      expect(existsSync(path.join(installRoot, 'lib', 'qwen-code'))).toBe(
        false,
      );
      expect(existsSync(path.join(installRoot, 'bin', 'qwen'))).toBe(false);
      expect(readScript(rcFile)).toBe('before\nafter\n');
      expect(existsSync(sourceJson)).toBe(true);
      expect(existsSync(settingsJson)).toBe(true);

      runUnixUninstaller(installRoot, home, { QWEN_UNINSTALL_PURGE: '1' });

      expect(existsSync(sourceJson)).toBe(false);
      expect(existsSync(settingsJson)).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  itOnUnix(
    'removes only installer-owned shell rc PATH lines during uninstall',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-uninstall-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');
        runUnixInstaller(archive, installRoot, home);

        const rcFile = path.join(home, '.zshrc');
        writeFileSync(
          rcFile,
          [
            'before',
            '# Added by qwen-code installer (multi-qwen shadow fix)   ',
            `export PATH='${installRoot}/bin':$PATH`,
            'middle',
            '# Added by qwen-code installer (multi-qwen shadow fix)',
            'echo keep-me',
            'after',
          ].join('\n') + '\n',
        );

        runUnixUninstaller(installRoot, home);

        expect(readScript(rcFile)).toBe(
          ['before', 'middle', 'echo keep-me', 'after'].join('\n') + '\n',
        );
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        restoreMinimalDist(createdDist);
      }
    },
  );

  // 【補足】既存の別の qwen が PATH 上にあり、新しいインストールが隠れてしまう場合に警告することを確認する。
  itOnUnix(
    'warns when an existing qwen could shadow the standalone install',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const fakeBin = path.join(tmpDir, 'old-bin');
        const existingQwen = path.join(fakeBin, 'qwen');
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');

        mkdirSync(fakeBin, { recursive: true });
        writeFileSync(existingQwen, '#!/usr/bin/env sh\necho old-qwen\n');
        chmodSync(existingQwen, 0o755);

        const output = runUnixInstaller(
          archive,
          installRoot,
          home,
          'standalone',
          {
            PATH: `${fakeBin}:${process.env.PATH}`,
            SHELL: '/bin/bash',
          },
        ).toString();

        const installedBin = path.join(installRoot, 'bin', 'qwen');
        const bashrc = readScript(path.join(home, '.bashrc'));

        expect(output).toContain('installed successfully, to start:');
        expect(output).toContain(
          'Other qwen executables were found and may shadow the new install',
        );
        expect(output).toContain(existingQwen);
        expect(output).toContain('source ~/.bashrc');
        expect(bashrc).toContain('# Qwen Code PATH block begin');
        expect(bashrc).toContain(
          `export PATH='${path.join(installRoot, 'bin')}':$PATH`,
        );

        const resolvedQwen = execFileSync(
          'bash',
          ['-c', 'source "${HOME}/.bashrc"; command -v qwen'],
          {
            env: {
              ...process.env,
              HOME: home,
              PATH: `${fakeBin}:${process.env.PATH}`,
              SHELL: '/bin/bash',
            },
          },
        )
          .toString()
          .trim();
        expect(resolvedQwen).toBe(installedBin);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        restoreMinimalDist(createdDist);
      }
    },
  );

  itOnUnix(
    'prints a shell reload hint when the install dir is not on PATH yet',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');

        const output = runUnixInstaller(
          archive,
          installRoot,
          home,
          'standalone',
          // Minimal PATH keeps the fresh install dir off the invoking
          // shell's PATH so the reload hint is always printed. The shadow
          // warning is NOT asserted on either way: PRE_INSTALL_QWENS also
          // scans well-known absolute paths (/usr/local/bin etc.), so its
          // output depends on the host machine.
          //
          // 日本語
          // PATH を最小限にして、新しいインストール先が呼び出し元シェルの PATH に入らないようにし、
          // 再読み込みの案内が必ず表示されるようにする。シャドウ（別の qwen に隠れる）警告はどちらの
          // 向きでも検査しない: PRE_INSTALL_QWENS は既知の絶対パス（/usr/local/bin など）も調べるので、
          // 出力がホストマシンに依存するため。
          { SHELL: '/bin/bash', PATH: '/usr/bin:/bin' },
        ).toString();

        expect(output).toContain('source ~/.bashrc');
        expect(output).toContain('Load new PATH');
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        restoreMinimalDist(createdDist);
      }
    },
  );

  itOnUnix(
    'points the reload hint at ~/.bash_profile when it is the rc file written',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');
        const bashProfile = path.join(home, '.bash_profile');

        // Default macOS bash setup: ~/.bash_profile exists, ~/.bashrc does
        // not, so maybe_update_shell_path falls back to ~/.bash_profile.
        //
        // 日本語
        // macOS の bash の標準構成: ~/.bash_profile はあるが ~/.bashrc は無いので、
        // maybe_update_shell_path は ~/.bash_profile に書き込む方へフォールバックする。
        mkdirSync(home, { recursive: true });
        writeFileSync(bashProfile, '# existing profile\n');

        const output = runUnixInstaller(
          archive,
          installRoot,
          home,
          'standalone',
          { SHELL: '/bin/bash', PATH: '/usr/bin:/bin' },
        ).toString();

        expect(readFileSync(bashProfile, 'utf8')).toContain(
          '# Qwen Code PATH block begin',
        );
        // An ANSI reset sits between "in" and the rc name, so match the
        // success message and the reload hint on the rc name alone.
        //
        // 日本語
        // "in" と rc ファイル名の間に ANSI のリセットコード（色指定の解除）が入るので、
        // 成功メッセージと再読み込みの案内は rc ファイル名だけで照合する。
        expect(output).toContain('source ~/.bash_profile');
        expect(output).not.toContain('~/.bashrc');
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        restoreMinimalDist(createdDist);
      }
    },
  );

  itOnUnix(
    'appends a fresh PATH block when an existing PATH line is not last',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const fakeBin = path.join(tmpDir, 'old-bin');
        const existingQwen = path.join(fakeBin, 'qwen');
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');
        const installBinDir = path.join(installRoot, 'bin');
        const installedBin = path.join(installBinDir, 'qwen');
        const bashrc = path.join(home, '.bashrc');

        mkdirSync(fakeBin, { recursive: true });
        mkdirSync(home, { recursive: true });
        writeFileSync(existingQwen, '#!/usr/bin/env sh\necho old-qwen\n');
        chmodSync(existingQwen, 0o755);
        writeFileSync(
          bashrc,
          [
            `export PATH='${installBinDir}':$PATH`,
            `export PATH='${fakeBin}':$PATH`,
          ].join('\n') + '\n',
        );

        runUnixInstaller(archive, installRoot, home, 'standalone', {
          PATH: `${fakeBin}:${process.env.PATH}`,
          SHELL: '/bin/bash',
        });

        const bashrcContents = readScript(bashrc);
        expect(bashrcContents).toContain('# Qwen Code PATH block begin');
        expect(
          bashrcContents.endsWith(
            [
              '# Qwen Code PATH block begin',
              `export PATH='${installBinDir}':$PATH`,
              '# Qwen Code PATH block end',
              '',
            ].join('\n'),
          ),
        ).toBe(true);

        const resolvedQwen = execFileSync(
          'bash',
          ['-c', 'source "${HOME}/.bashrc"; command -v qwen'],
          {
            env: {
              ...process.env,
              HOME: home,
              PATH: `${fakeBin}:${process.env.PATH}`,
              SHELL: '/bin/bash',
            },
          },
        )
          .toString()
          .trim();
        expect(resolvedQwen).toBe(installedBin);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        restoreMinimalDist(createdDist);
      }
    },
  );

  itOnUnix(
    'removes installer-owned shell rc PATH blocks even when extra lines are inserted',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-uninstall-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');
        runUnixInstaller(archive, installRoot, home);

        const rcFile = path.join(home, '.zshrc');
        writeFileSync(
          rcFile,
          [
            'before',
            '# Qwen Code PATH block begin',
            '# inserted by another tool',
            `export PATH='${installRoot}/bin':$PATH`,
            '# Qwen Code PATH block end',
            'after',
          ].join('\n') + '\n',
        );

        runUnixUninstaller(installRoot, home);

        expect(readScript(rcFile)).toBe('before\nafter\n');
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        restoreMinimalDist(createdDist);
      }
    },
  );

  itOnUnix(
    'preserves malformed shell rc PATH blocks without an end marker',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-uninstall-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');
        runUnixInstaller(archive, installRoot, home);

        const rcFile = path.join(home, '.zshrc');
        writeFileSync(
          rcFile,
          [
            'before',
            '# Qwen Code PATH block begin',
            `export PATH='${installRoot}/bin':$PATH`,
            'user content that must stay',
            'after',
          ].join('\n') + '\n',
        );

        runUnixUninstaller(installRoot, home);

        expect(readScript(rcFile)).toBe(
          [
            'before',
            '# Qwen Code PATH block begin',
            `export PATH='${installRoot}/bin':$PATH`,
            'user content that must stay',
            'after',
          ].join('\n') + '\n',
        );
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        restoreMinimalDist(createdDist);
      }
    },
  );

  // 【補足】空白や記号を含むインストール先パスでも、生成されるラッパースクリプトや rc ファイルの
  // PATH 行が正しくクォートされる（シェルインジェクションや分割が起きない）ことを確認する。
  itOnUnix('shell-quotes custom install paths in the generated wrapper', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const archive = packageFakeStandalone(tmpDir);
      const installRoot = path.join(tmpDir, 'install');
      const home = path.join(tmpDir, 'home');
      const installLibDir = path.join(
        installRoot,
        'lib',
        'qwen-code$(touch qwen-pwned)',
      );

      runUnixInstaller(archive, installRoot, home, 'standalone', {
        QWEN_INSTALL_LIB_DIR: installLibDir,
      });

      const version = execFileSync(
        path.join(installRoot, 'bin', 'qwen'),
        ['--version'],
        {
          cwd: tmpDir,
        },
      )
        .toString()
        .trim();
      expect(version).toBe('0.0.0-smoke');
      expect(existsSync(path.join(tmpDir, 'qwen-pwned'))).toBe(false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  itOnUnix(
    'shell-quotes PATH updates written to shell rc files',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const fakeBin = path.join(tmpDir, 'shadow-bin');
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');
        const marker = path.join(tmpDir, 'qwen-pwned');
        const unsafeBinDir = path.join(
          installRoot,
          'bin path $(touch qwen-pwned)',
        );

        mkdirSync(fakeBin, { recursive: true });
        writeFileSync(path.join(fakeBin, 'qwen'), '#!/usr/bin/env sh\n');
        chmodSync(path.join(fakeBin, 'qwen'), 0o755);

        runUnixInstaller(archive, installRoot, home, 'standalone', {
          PATH: `${fakeBin}:${process.env.PATH}`,
          SHELL: '/bin/bash',
          QWEN_INSTALL_BIN_DIR: unsafeBinDir,
        });

        const bashrc = path.join(home, '.bashrc');
        expect(readScript(bashrc)).toContain(
          `export PATH='${unsafeBinDir}':$PATH`,
        );
        execFileSync('bash', ['-c', `source "${bashrc}"`], {
          cwd: tmpDir,
          stdio: 'pipe',
        });
        expect(existsSync(marker)).toBe(false);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        restoreMinimalDist(createdDist);
      }
    },
    15000,
  );

  itOnUnix(
    'skips shell rc PATH updates for unsupported shells',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const fakeBin = path.join(tmpDir, 'shadow-bin');
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');

        mkdirSync(fakeBin, { recursive: true });
        writeFileSync(path.join(fakeBin, 'qwen'), '#!/usr/bin/env sh\n');
        chmodSync(path.join(fakeBin, 'qwen'), 0o755);

        const output = runUnixInstaller(
          archive,
          installRoot,
          home,
          'standalone',
          {
            PATH: `${fakeBin}:${process.env.PATH}`,
            SHELL: '/bin/tcsh',
          },
        ).toString();

        expect(output).toContain('Unsupported shell for automatic PATH update');
        expect(output).toContain(path.join(installRoot, 'bin'));
        expect(existsSync(path.join(home, '.profile'))).toBe(false);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        restoreMinimalDist(createdDist);
      }
    },
    15000,
  );

  // 【補足】HEAD リクエストでアーカイブの存在確認ができないサーバーでも、Range 付き GET で
  // 代替確認できることを確認する。
  itOnUnix(
    'uses ranged GET fallback when archive HEAD probes fail',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const checksumFile = path.join(path.dirname(archive), 'SHA256SUMS');
        const fakeBin = path.join(tmpDir, 'bin');
        const curlLog = path.join(tmpDir, 'curl-urls.log');
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');

        mkdirSync(fakeBin, { recursive: true });
        writeFileSync(
          path.join(fakeBin, 'uname'),
          [
            '#!/usr/bin/env sh',
            'case "$1" in',
            '  -s) echo Linux ;;',
            '  -m) echo x86_64 ;;',
            '  *) /usr/bin/uname "$@" ;;',
            'esac',
            '',
          ].join('\n'),
        );
        writeFileSync(
          path.join(fakeBin, 'curl'),
          [
            '#!/usr/bin/env sh',
            'url=',
            'dest=',
            'is_head=0',
            'is_range=0',
            'while [ "$#" -gt 0 ]; do',
            '  case "$1" in',
            '    -o) shift; dest="$1" ;;',
            '    --range|-r) is_range=1; shift ;;',
            '    -H) shift; case "$1" in Range:*) is_range=1 ;; esac ;;',
            '    -*) case "$1" in *I*) is_head=1 ;; esac ;;',
            '    http*) url="$1" ;;',
            '  esac',
            '  shift',
            'done',
            'printf "%s %s %s\\n" "$url" "$is_head" "$is_range" >> "$QWEN_FAKE_CURL_LOG"',
            'case "$url" in',
            '  */qwen-code-linux-x64.tar.gz)',
            '    if [ "$is_head" = "1" ]; then exit 22; fi',
            '    if [ "$is_range" = "1" ]; then : > "${dest:-/dev/null}"; exit 0; fi',
            '    cp "$QWEN_FAKE_ARCHIVE" "$dest"; exit 0 ;;',
            '  */SHA256SUMS)',
            '    cp "$QWEN_FAKE_SHA256SUMS" "$dest"; exit 0 ;;',
            '  *)',
            '    echo "unexpected url: $url" >&2',
            '    exit 22 ;;',
            'esac',
            '',
          ].join('\n'),
        );
        writeFileSync(
          path.join(fakeBin, 'node'),
          [
            '#!/usr/bin/env sh',
            'if [ "$1" = "-p" ]; then echo 22.0.0; exit 0; fi',
            'exit 0',
            '',
          ].join('\n'),
        );
        writeFileSync(
          path.join(fakeBin, 'npm'),
          '#!/usr/bin/env sh\necho npm fallback should not run >&2\nexit 1\n',
        );
        for (const command of ['uname', 'curl', 'node', 'npm']) {
          chmodSync(path.join(fakeBin, command), 0o755);
        }

        const output = execFileSync(
          'bash',
          [
            'scripts/installation/install-qwen-standalone.sh',
            '--method',
            'detect',
            '--base-url',
            'https://example.com/qwen-code',
            '--source',
            'smoke',
          ],
          {
            env: {
              ...process.env,
              HOME: home,
              PATH: `${fakeBin}:${process.env.PATH}`,
              QWEN_FAKE_ARCHIVE: archive,
              QWEN_FAKE_SHA256SUMS: checksumFile,
              QWEN_FAKE_CURL_LOG: curlLog,
              QWEN_INSTALL_ROOT: installRoot,
            },
            stdio: 'pipe',
          },
        ).toString();

        const curlUrls = readScript(curlLog);
        expect(curlUrls).toContain('qwen-code-linux-x64.tar.gz 1 0');
        expect(curlUrls).toContain('qwen-code-linux-x64.tar.gz 0 1');
        expect(output).toContain('Downloading qwen-code-linux-x64.tar.gz');
        expect(output).not.toContain('Falling back to npm installation');
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        restoreMinimalDist(createdDist);
      }
    },
    15000,
  );

  itOnUnix(
    'adds a new shell rc PATH entry when reinstalling with a different bin dir',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');
        const firstBinDir = path.join(installRoot, 'bin-one');
        const secondBinDir = path.join(installRoot, 'bin-two');

        runUnixInstaller(archive, installRoot, home, 'standalone', {
          SHELL: '/bin/bash',
          QWEN_INSTALL_BIN_DIR: firstBinDir,
        });
        runUnixInstaller(archive, installRoot, home, 'standalone', {
          SHELL: '/bin/bash',
          QWEN_INSTALL_BIN_DIR: secondBinDir,
        });

        const bashrc = readScript(path.join(home, '.bashrc'));
        expect(bashrc).toContain(`export PATH='${firstBinDir}':$PATH`);
        expect(bashrc).toContain(`export PATH='${secondBinDir}':$PATH`);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        restoreMinimalDist(createdDist);
      }
    },
    15000,
  );

  // 【補足】以下はアーカイブの安全性チェックの E2E。改ざん、SHA256SUMS 欠如、シンボリックリンクや
  // パストラバーサル（../ でインストール先の外に書き込む）を含むアーカイブ、空アーカイブを拒否する。
  itOnUnix('rejects a tampered local archive', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const archive = packageFakeStandalone(tmpDir);
      appendFileSync(archive, 'tamper');

      expect(() =>
        runUnixInstaller(
          archive,
          path.join(tmpDir, 'install'),
          path.join(tmpDir, 'home'),
        ),
      ).toThrow(/Checksum mismatch/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  itOnUnix('rejects a local archive when SHA256SUMS is missing', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const archive = packageFakeStandalone(tmpDir);
      rmSync(path.join(path.dirname(archive), 'SHA256SUMS'), { force: true });

      expect(() =>
        runUnixInstaller(
          archive,
          path.join(tmpDir, 'install'),
          path.join(tmpDir, 'home'),
        ),
      ).toThrow(/SHA256SUMS not found/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  itOnUnix('rejects standalone archives containing symlinks', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const archive = createSymlinkStandaloneArchive(tmpDir);

      expect(() =>
        runUnixInstaller(
          archive,
          path.join(tmpDir, 'install'),
          path.join(tmpDir, 'home'),
        ),
      ).toThrow(/Archive contains symlinks/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  itOnUnix('rejects empty standalone archives', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const archive = path.join(tmpDir, 'qwen-code-linux-x64.tar.gz');
      execFileSync('tar', ['-czf', archive, '-T', '/dev/null'], {
        stdio: 'ignore',
      });
      writeChecksumFile(tmpDir, path.basename(archive));

      expect(() =>
        runUnixInstaller(
          archive,
          path.join(tmpDir, 'install'),
          path.join(tmpDir, 'home'),
        ),
      ).toThrow(/Archive is empty/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  itOnUnixWithZip(
    'rejects standalone archives containing path traversal entries',
    () => {
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const archive = createTraversalStandaloneArchive(tmpDir);

        expect(() =>
          runUnixInstaller(
            archive,
            path.join(tmpDir, 'install'),
            path.join(tmpDir, 'home'),
          ),
        ).toThrow(/Archive contains unsafe path/);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】インストール先に Qwen Code 以外のディレクトリがある場合、削除せずバックアップしてから上書きする。
  itOnUnix('backs up and overwrites a non-managed install directory', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const archive = packageFakeStandalone(tmpDir);
      const installRoot = path.join(tmpDir, 'install');
      const installDir = path.join(installRoot, 'lib', 'qwen-code');
      mkdirSync(installDir, { recursive: true });
      writeFileSync(path.join(installDir, 'important.txt'), 'keep me\n');

      const output = runUnixInstaller(
        archive,
        installRoot,
        path.join(tmpDir, 'home'),
      ).toString();

      expect(output).toContain('not a Qwen Code standalone install');
      expect(output).toContain('Backing up to');

      // Original directory should be backed up, not destroyed
      // 元のディレクトリは破棄されずにバックアップされていること
      const backups = readdirSync(path.join(installRoot, 'lib')).filter((e) =>
        e.startsWith('qwen-code.backup.'),
      );
      expect(backups.length).toBe(1);
      expect(
        readScript(path.join(installRoot, 'lib', backups[0], 'important.txt')),
      ).toBe('keep me\n');

      // New install should be at the original location
      // 新しいインストールは元の場所に置かれていること
      expect(existsSync(path.join(installDir, 'manifest.json'))).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  // 【補足】以下は npm フォールバックの E2E。detect モードでも「アーカイブが壊れている」場合は
  // npm に逃げず失敗する（安全性の問題を隠さないため）。「アーカイブが無い」場合だけ npm に切り替える。
  itOnUnix('does not fall back to npm when detect finds a bad archive', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const archive = packageFakeStandalone(tmpDir);
      appendFileSync(archive, 'tamper');

      let failureMessage = '';
      try {
        runUnixInstaller(
          archive,
          path.join(tmpDir, 'install'),
          path.join(tmpDir, 'home'),
          'detect',
        );
      } catch (error) {
        failureMessage = error.message;
      }

      expect(failureMessage).toContain('Checksum mismatch');
      expect(failureMessage).toContain('Standalone install failed');
      expect(failureMessage).not.toContain('Falling back to npm installation');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  itOnUnix(
    'falls back to npm in detect mode when archive is unavailable',
    () => {
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const fakeBin = path.join(tmpDir, 'bin');
        const home = path.join(tmpDir, 'home');
        const npmLog = path.join(tmpDir, 'npm-args.txt');
        mkdirSync(fakeBin, { recursive: true });
        mkdirSync(home, { recursive: true });

        writeFileSync(
          path.join(fakeBin, 'curl'),
          '#!/usr/bin/env sh\nexit 22\n',
        );
        writeFileSync(
          path.join(fakeBin, 'node'),
          [
            '#!/usr/bin/env sh',
            'if [ "$1" = "-p" ]; then',
            '  case "$2" in',
            '    *split*) echo 22 ;;',
            '    *) echo 22.0.0 ;;',
            '  esac',
            '  exit 0',
            'fi',
            'exit 0',
            '',
          ].join('\n'),
        );
        writeFileSync(
          path.join(fakeBin, 'npm'),
          [
            '#!/usr/bin/env sh',
            'case "$1" in',
            '  -v) echo 10.0.0 ;;',
            '  prefix) echo "$QWEN_FAKE_NPM_PREFIX" ;;',
            '  install) printf "%s\\n" "$*" > "$QWEN_FAKE_NPM_LOG" ;;',
            'esac',
            'exit 0',
            '',
          ].join('\n'),
        );
        writeFileSync(
          path.join(fakeBin, 'qwen'),
          '#!/usr/bin/env sh\necho 0.0.0-npm\n',
        );
        for (const command of ['curl', 'node', 'npm', 'qwen']) {
          chmodSync(path.join(fakeBin, command), 0o755);
        }

        const output = execFileSync(
          'bash',
          [
            'scripts/installation/install-qwen-standalone.sh',
            '--method',
            'detect',
            '--base-url',
            'https://example.invalid/qwen-code',
            '--source',
            'smoke',
          ],
          {
            env: {
              ...process.env,
              HOME: home,
              PATH: `${fakeBin}:${process.env.PATH}`,
              QWEN_FAKE_NPM_LOG: npmLog,
              QWEN_FAKE_NPM_PREFIX: path.join(tmpDir, 'npm-prefix'),
            },
            stdio: 'pipe',
          },
        ).toString();

        expect(output).toContain('Falling back to npm installation');
        expect(readScript(npmLog)).toContain(
          'install -g @qwen-code/qwen-code@latest --registry',
        );
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  itOnUnix('passes pinned versions through to npm fallback', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const fakeBin = path.join(tmpDir, 'bin');
      const home = path.join(tmpDir, 'home');
      const npmLog = path.join(tmpDir, 'npm-args.txt');
      mkdirSync(fakeBin, { recursive: true });
      mkdirSync(home, { recursive: true });

      writeFileSync(path.join(fakeBin, 'curl'), '#!/usr/bin/env sh\nexit 22\n');
      writeFileSync(
        path.join(fakeBin, 'node'),
        [
          '#!/usr/bin/env sh',
          'if [ "$1" = "-p" ]; then',
          '  case "$2" in',
          '    *split*) echo 22 ;;',
          '    *) echo 22.0.0 ;;',
          '  esac',
          '  exit 0',
          'fi',
          'exit 0',
          '',
        ].join('\n'),
      );
      writeFileSync(
        path.join(fakeBin, 'npm'),
        [
          '#!/usr/bin/env sh',
          'case "$1" in',
          '  -v) echo 10.0.0 ;;',
          '  prefix) echo "$QWEN_FAKE_NPM_PREFIX" ;;',
          '  install) printf "%s\\n" "$*" > "$QWEN_FAKE_NPM_LOG" ;;',
          'esac',
          'exit 0',
          '',
        ].join('\n'),
      );
      for (const command of ['curl', 'node', 'npm']) {
        chmodSync(path.join(fakeBin, command), 0o755);
      }

      execFileSync(
        'bash',
        [
          'scripts/installation/install-qwen-standalone.sh',
          '--method',
          'detect',
          '--base-url',
          'https://example.invalid/qwen-code',
          '--version',
          'v0.15.10',
        ],
        {
          env: {
            ...process.env,
            HOME: home,
            PATH: `${fakeBin}:${process.env.PATH}`,
            QWEN_FAKE_NPM_LOG: npmLog,
            QWEN_FAKE_NPM_PREFIX: path.join(tmpDir, 'npm-prefix'),
          },
          stdio: 'pipe',
        },
      );

      expect(readScript(npmLog)).toContain(
        'install -g @qwen-code/qwen-code@0.15.10 --registry',
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  itOnUnix('preserves context when npm fallback also fails', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const fakeBin = path.join(tmpDir, 'bin');
      mkdirSync(fakeBin, { recursive: true });
      writeFileSync(path.join(fakeBin, 'curl'), '#!/usr/bin/env sh\nexit 22\n');
      // Shadow any system Node on PATH (e.g. /usr/bin/node on self-hosted
      // runners) with a stub that fails version detection, so the npm fallback
      // deterministically fails with "Unable to determine Node.js version"
      // regardless of whether the host has Node installed in /usr/bin.
      //
      // 日本語
      // PATH 上のシステムの Node（例: セルフホストランナーの /usr/bin/node）を、バージョン検出に
      // 失敗するスタブで隠す。こうすると、ホストの /usr/bin に Node があるかどうかに関係なく、npm
      // フォールバックが必ず "Unable to determine Node.js version" で失敗する。
      writeFileSync(path.join(fakeBin, 'node'), '#!/usr/bin/env sh\nexit 1\n');
      chmodSync(path.join(fakeBin, 'curl'), 0o755);
      chmodSync(path.join(fakeBin, 'node'), 0o755);

      let failureMessage = '';
      try {
        execFileSync(
          'bash',
          [
            'scripts/installation/install-qwen-standalone.sh',
            '--method',
            'detect',
            '--base-url',
            'https://example.invalid/qwen-code',
            '--source',
            'smoke',
          ],
          {
            env: {
              HOME: path.join(tmpDir, 'home'),
              PATH: `${fakeBin}:/usr/bin:/bin`,
            },
            stdio: 'pipe',
          },
        );
      } catch (error) {
        failureMessage = [
          error.message,
          error.stdout?.toString() || '',
          error.stderr?.toString() || '',
        ].join('\n');
      }

      expect(failureMessage).toContain('Falling back to npm installation');
      expect(failureMessage).toMatch(
        /Node\.js was not found|Unable to determine Node\.js version/,
      );
      expect(failureMessage).toContain('npm fallback also failed');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// 【補足】install-qwen-standalone.bat を cmd.exe で実際に実行する Windows 専用 E2E。
// runWindowsInstaller()/runWindowsCommand() 経由で実行し、QWEN_NO_MODIFY_PATH=1 により
// レジストリの PATH は変更しない。Linux/macOS 版と同様の観点（検証・フォールバック）を確認する。
describe('Windows installer end-to-end', () => {
  itOnWindows(
    'installs a local standalone archive with checksum verification',
    () => {
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const archive = createFakeWindowsStandaloneArchive(tmpDir);
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');
        runWindowsInstaller(archive, installRoot, home);

        const persistentPaths = runWindowsCommand(
          `powershell -NoProfile -Command "[Environment]::GetEnvironmentVariable('Path', 'User'); [Environment]::GetEnvironmentVariable('Path', 'Machine')"`,
        ).toString();
        expect(persistentPaths.toLowerCase()).not.toContain(
          installRoot.toLowerCase(),
        );

        expect(existsSync(path.join(installRoot, 'bin', 'qwen.cmd'))).toBe(
          true,
        );
        expect(
          existsSync(path.join(installRoot, 'qwen-code', 'node', 'node.exe')),
        ).toBe(true);
        expect(readScript(path.join(home, '.qwen', 'source.json'))).toContain(
          '"source": "smoke"',
        );

        const version = runWindowsCommand(
          `call "${path.join(installRoot, 'bin', 'qwen.cmd')}" --version`,
          { USERPROFILE: home },
        )
          .toString()
          .trim();
        expect(version).toBe('0.0.0-smoke');
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】Issue #7118 の回帰テスト: PowerShell 7 のモジュールパスが混ざった環境では Windows
  // PowerShell 5 が Get-FileHash を解決できないことがある。その状態でもインストールできることを確認する。
  // ({ skip }) は vitest のテストコンテキストで、条件次第で実行中に skip するために使う。
  itOnWindows(
    '#7118 installs when Windows PowerShell cannot resolve Get-FileHash',
    ({ skip }) => {
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const programFiles =
          process.env.ProgramW6432 || process.env.ProgramFiles;
        const systemRoot = process.env.SystemRoot;
        const userProfile = process.env.USERPROFILE;
        if (!programFiles || !systemRoot || !userProfile) {
          throw new Error('Windows environment paths are unavailable.');
        }

        const powerShell7ModuleRoot = path.join(
          programFiles,
          'PowerShell',
          '7',
          'Modules',
        );
        if (!existsSync(powerShell7ModuleRoot)) {
          skip('PowerShell 7 modules are unavailable on this Windows host.');
          return;
        }

        const modulePath = [
          powerShell7ModuleRoot,
          path.join(userProfile, 'Documents', 'WindowsPowerShell', 'Modules'),
          path.join(programFiles, 'WindowsPowerShell', 'Modules'),
          path.join(
            systemRoot,
            'system32',
            'WindowsPowerShell',
            'v1.0',
            'Modules',
          ),
        ].join(path.delimiter);
        const getFileHashState = runWindowsCommand(
          `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$command = Get-Command 'Get-FileHash' -ErrorAction SilentlyContinue; if ($null -eq $command) { [Console]::Write('absent') } else { [Console]::Write('present') }"`,
          { PSModulePath: modulePath },
        )
          .toString()
          .trim();
        expect(['absent', 'present']).toContain(getFileHashState);
        if (getFileHashState === 'present') {
          skip(
            'This Windows host does not reproduce #7118 with PowerShell 7 modules first.',
          );
          return;
        }

        const archive = createFakeWindowsStandaloneArchive(tmpDir);
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');
        const output = runWindowsInstaller(
          archive,
          installRoot,
          home,
          'standalone',
          { PSModulePath: modulePath },
        ).toString();

        expect(output).not.toMatch(
          /Could not calculate SHA-256|SHA-256 calculation failed|Get-FileHash/,
        );
        expect(existsSync(path.join(installRoot, 'bin', 'qwen.cmd'))).toBe(
          true,
        );
        expect(
          existsSync(path.join(installRoot, 'qwen-code', 'node', 'node.exe')),
        ).toBe(true);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  itOnWindows('rejects a tampered local archive', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const archive = createFakeWindowsStandaloneArchive(tmpDir);
      const installRoot = path.join(tmpDir, 'install');
      const home = path.join(tmpDir, 'home');
      appendFileSync(archive, 'tamper');

      expect(() => runWindowsInstaller(archive, installRoot, home)).toThrow(
        /Checksum mismatch/,
      );
      expectNoStandaloneInstallSideEffects(installRoot, home);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  itOnWindows('reports an underlying checksum calculation error', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const archive = path.join(tmpDir, 'qwen-code-win-x64.zip');
      const installRoot = path.join(tmpDir, 'install');
      const home = path.join(tmpDir, 'home');
      mkdirSync(archive);
      writeFileSync(
        path.join(tmpDir, 'SHA256SUMS'),
        `${'0'.repeat(64)}  ${path.basename(archive)}\n`,
      );

      const failureMessage = captureFailure(() =>
        runWindowsInstaller(archive, installRoot, home),
      );
      expect(failureMessage).toContain(
        'ERROR: Could not calculate SHA-256 checksum for archive.',
      );
      expect(failureMessage).toMatch(/SHA-256 calculation failed: .+/);
      expect(failureMessage).not.toContain('Checksum mismatch');
      expect(failureMessage).not.toContain('Failed to inspect archive');
      expect(failureMessage).not.toContain(
        'Failed to extract standalone archive',
      );
      expectNoStandaloneInstallSideEffects(installRoot, home);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  itOnWindows('rejects unsafe environment-derived install paths', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const archive = createFakeWindowsStandaloneArchive(tmpDir);
      const marker = path.join(tmpDir, 'pwned.txt');

      expect(() =>
        runWindowsInstaller(
          archive,
          path.join(tmpDir, 'install'),
          path.join(tmpDir, 'home'),
          'standalone',
          {
            QWEN_INSTALL_ROOT: `${path.join(tmpDir, 'install')}" & echo pwned > "${marker}" & "`,
          },
        ),
      ).toThrow(/unsafe command characters/);
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  itOnWindows(
    'resolves Aliyun latest through a single VERSION pointer before downloading archives',
    () => {
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const archive = createFakeWindowsStandaloneArchive(tmpDir);
        const checksumFile = path.join(path.dirname(archive), 'SHA256SUMS');
        const fakeBin = path.join(tmpDir, 'bin');
        const curlLog = path.join(tmpDir, 'curl-urls.log');
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');

        const fakeCurl = createFakeWindowsCurlCommand(fakeBin);

        const output = runWindowsCommand(
          [
            `call "${path.resolve('scripts/installation/install-qwen-standalone.bat')}"`,
            '--method',
            'standalone',
            '--mirror',
            'aliyun',
            '--source',
            'smoke',
          ].join(' '),
          {
            USERPROFILE: home,
            QWEN_INSTALL_ROOT: installRoot,
            QWEN_FAKE_ARCHIVE: archive,
            QWEN_FAKE_SHA256SUMS: checksumFile,
            QWEN_FAKE_CURL_LOG: curlLog,
            QWEN_INSTALL_CURL_EXE: fakeCurl,
            ...prependWindowsPath(fakeBin),
            PROCESSOR_ARCHITECTURE: 'AMD64',
            PROCESSOR_ARCHITEW6432: '',
          },
        ).toString();

        const curlUrls = readScript(curlLog);
        expect(curlUrls).toContain('/releases/qwen-code/latest/VERSION');
        expect(curlUrls).toContain(
          '/releases/qwen-code/v0.0.0/qwen-code-win-x64.zip',
        );
        expect(curlUrls).toContain('/releases/qwen-code/v0.0.0/SHA256SUMS');
        expect(curlUrls).not.toContain(
          '/releases/qwen-code/latest/qwen-code-win-x64.zip',
        );
        expect(output).toContain('Downloading qwen-code-win-x64.zip');
        expect(existsSync(path.join(installRoot, 'bin', 'qwen.cmd'))).toBe(
          true,
        );
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  itOnWindows(
    'falls back to npm in detect mode when archive is unavailable',
    () => {
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const fakeBin = path.join(tmpDir, 'bin');
        const npmLog = path.join(tmpDir, 'npm-install.log');
        createFakeWindowsNpmTools(fakeBin);

        const output = runWindowsCommand(
          [
            `call "${path.resolve('scripts/installation/install-qwen-standalone.bat')}"`,
            '--method',
            'detect',
            '--source',
            'smoke',
          ].join(' '),
          {
            USERPROFILE: path.join(tmpDir, 'home'),
            QWEN_INSTALL_ROOT: path.join(tmpDir, 'install'),
            QWEN_FAKE_NPM_LOG: npmLog,
            QWEN_FAKE_NPM_PREFIX: path.join(tmpDir, 'npm-prefix'),
            ...prependWindowsPath(fakeBin),
            PROCESSOR_ARCHITECTURE: 'ARM64',
            PROCESSOR_ARCHITEW6432: '',
          },
        ).toString();

        expect(output).toContain('Falling back to npm installation');
        expect(readScript(npmLog)).toContain(
          'install -g @qwen-code/qwen-code@latest --registry',
        );
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  itOnWindows('passes pinned versions through to npm fallback', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const fakeBin = path.join(tmpDir, 'bin');
      const npmLog = path.join(tmpDir, 'npm-install.log');
      createFakeWindowsNpmTools(fakeBin);

      runWindowsCommand(
        [
          `call "${path.resolve('scripts/installation/install-qwen-standalone.bat')}"`,
          '--method',
          'detect',
          '--source',
          'smoke',
          '--version',
          'v0.15.10',
        ].join(' '),
        {
          USERPROFILE: path.join(tmpDir, 'home'),
          QWEN_INSTALL_ROOT: path.join(tmpDir, 'install'),
          QWEN_FAKE_NPM_LOG: npmLog,
          QWEN_FAKE_NPM_PREFIX: path.join(tmpDir, 'npm-prefix'),
          ...prependWindowsPath(fakeBin),
          PROCESSOR_ARCHITECTURE: 'ARM64',
          PROCESSOR_ARCHITEW6432: '',
        },
      );

      expect(readScript(npmLog)).toContain(
        'install -g @qwen-code/qwen-code@0.15.10 --registry',
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  itOnWindows('preserves context when npm fallback also fails', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const fakeBin = path.join(tmpDir, 'bin');
      mkdirSync(fakeBin, { recursive: true });
      writeFileSync(
        path.join(fakeBin, 'node.cmd'),
        ['@echo off', 'exit /b 1', ''].join('\r\n'),
      );

      let failureMessage = '';
      try {
        runWindowsCommand(
          [
            `call "${path.resolve('scripts/installation/install-qwen-standalone.bat')}"`,
            '--method',
            'detect',
            '--source',
            'smoke',
          ].join(' '),
          {
            USERPROFILE: path.join(tmpDir, 'home'),
            QWEN_INSTALL_ROOT: path.join(tmpDir, 'install'),
            ...prependWindowsPath(fakeBin),
            PROCESSOR_ARCHITECTURE: 'ARM64',
            PROCESSOR_ARCHITEW6432: '',
          },
        );
      } catch (error) {
        failureMessage = [
          error.message,
          error.stdout?.toString() || '',
          error.stderr?.toString() || '',
        ].join('\n');
      }

      expect(failureMessage).toContain('Falling back to npm installation');
      expect(failureMessage).toContain('Unable to determine Node.js version');
      expect(failureMessage).toContain('npm fallback also failed');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// 【補足】uninstall-qwen-standalone.ps1 を実行する Windows 専用 E2E。
describe('Windows PowerShell uninstaller end-to-end', () => {
  itOnWindows('prints help without deleting standalone files', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-uninstall-test-'));

    try {
      const installRoot = path.join(tmpDir, 'install');
      const installDir = path.join(installRoot, 'qwen-code');
      const home = path.join(tmpDir, 'home');
      createFakeWindowsStandaloneInstall(installRoot);

      const output = runWindowsPowerShellScript(
        'scripts/installation/uninstall-qwen-standalone.ps1',
        ['-Help'],
        {
          USERPROFILE: home,
          QWEN_INSTALL_ROOT: installRoot,
        },
      ).toString();

      expect(output).toContain('Usage:');
      expect(output).toContain('-Purge');
      expect(existsSync(installDir)).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  itOnWindows('purges the source marker while preserving other config', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-uninstall-test-'));

    try {
      const installRoot = path.join(tmpDir, 'install');
      const installDir = path.join(installRoot, 'qwen-code');
      const installBinDir = path.join(installRoot, 'bin');
      const home = path.join(tmpDir, 'home');
      const qwenConfigDir = path.join(home, '.qwen');
      const sourceMarker = path.join(qwenConfigDir, 'source.json');
      const settingsFile = path.join(qwenConfigDir, 'settings.json');

      createFakeWindowsStandaloneInstall(installRoot);
      mkdirSync(qwenConfigDir, { recursive: true });
      writeFileSync(sourceMarker, '{"source":"smoke"}\n');
      writeFileSync(settingsFile, '{"theme":"dark"}\n');

      const output = runWindowsPowerShellScript(
        'scripts/installation/uninstall-qwen-standalone.ps1',
        ['-Purge'],
        {
          USERPROFILE: home,
          QWEN_INSTALL_ROOT: installRoot,
        },
      ).toString();

      expect(output).toContain('Removed');
      expect(existsSync(installDir)).toBe(false);
      expect(existsSync(path.join(installBinDir, 'qwen.cmd'))).toBe(false);
      expect(existsSync(sourceMarker)).toBe(false);
      expect(readScript(settingsFile)).toContain('"theme":"dark"');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// 【補足】ここから下はテスト用ヘルパー関数（function 宣言は巻き上げられるので、上のテストから使える）。
//
// 【補足】ensureMinimalDist: 梱包スクリプトが読む dist/ を、最小限の偽ファイルで作り直す。
// 本物の dist/ があれば一意な名前に rename して退避し、戻り値の { backupPath, distPath } を
// restoreMinimalDist() に渡すと元に戻る。必ず try/finally で対にして呼ぶこと。
// includeCliEntry=false で cli-entry.js 欠如、includeNpmPackageArtifacts=true で npm 専用成果物の混入を再現する。
function ensureMinimalDist({
  includeCliEntry = true,
  includeNpmPackageArtifacts = false,
} = {}) {
  const distPath = path.resolve('dist');
  const backupPath = existsSync(distPath)
    ? path.join(
        path.dirname(distPath),
        `qwen-dist-backup-${process.pid}-${Date.now()}-${Math.random()
          .toString(16)
          .slice(2)}`,
      )
    : null;
  if (backupPath) {
    renameSync(distPath, backupPath);
  }

  mkdirSync(path.join(distPath, 'chunks'), { recursive: true });
  mkdirSync(path.join(distPath, 'mem0'), { recursive: true });
  for (const file of [
    'main.js',
    'app.html',
    'skills/generated-ui/SKILL.md',
    'THIRD_PARTY_NOTICES.txt',
  ]) {
    const asset = path.join(distPath, 'generated-ui', file);
    mkdirSync(path.dirname(asset), { recursive: true });
    writeFileSync(asset, 'generated-ui asset\n');
  }
  writeFileSync(path.join(distPath, 'mem0/main.js'), 'export {};\n');
  writeFileSync(
    path.join(distPath, 'mem0/write-confirmation.js'),
    'export {};\n',
  );
  mkdirSync(path.join(distPath, 'vendor'), { recursive: true });
  mkdirSync(path.join(distPath, 'bundled/qc-helper/docs'), {
    recursive: true,
  });
  writeFileSync(path.join(distPath, 'cli.js'), 'console.log("qwen");\n');
  writeFileSync(path.join(distPath, 'codeModeHost.js'), 'export {};\n');
  writeFileSync(path.join(distPath, 'mod-worker.js'), 'export {};\n');
  writeFileSync(path.join(distPath, 'sandboxBwrapRelay.js'), 'export {};\n');
  writeFileSync(path.join(distPath, 'sandboxLandlockRelay.js'), 'export {};\n');
  writeFileSync(path.join(distPath, 'sandboxFileWorker.js'), 'export {};\n');
  if (includeCliEntry) {
    writeFileSync(path.join(distPath, 'cli-entry.js'), 'import "./cli.js";\n');
    writeFileSync(path.join(distPath, 'execution-worker.js'), '');
  }
  if (includeNpmPackageArtifacts) {
    writeFileSync(
      path.join(distPath, 'export-transcript-document.js'),
      'window.QwenExportRenderer = true;\n',
    );
    writeFileSync(
      path.join(distPath, 'export-transcript-document.css'),
      'body{color:red}\n',
    );
    writeFileSync(
      path.join(distPath, 'postinstall.js'),
      'console.log("postinstall");\n',
    );
    mkdirSync(path.join(distPath, 'patches'), { recursive: true });
    writeFileSync(
      path.join(distPath, 'patches', 'dependency.patch'),
      'patch\n',
    );
  }
  writeFileSync(path.join(distPath, 'chunks/index.js'), 'export {};\n');
  writeFileSync(
    path.join(distPath, 'package.json'),
    JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.0.0' }),
  );
  return { backupPath, distPath };
}

function restoreMinimalDist(state) {
  rmSync(state?.distPath || path.resolve('dist'), {
    recursive: true,
    force: true,
  });
  if (state?.backupPath) {
    renameSync(state.backupPath, state.distPath);
  }
}

// 【補足】「echo 0.0.0-smoke」するだけの偽 node を含む Node.js ランタイム風 tar.gz を作る。
// options で安全なシンボリックリンク／外を指すリンク／循環リンクを仕込み、梱包側の検査を試せる。
function createFakeNodeArchive(tmpDir, options = {}) {
  const fakeNodeDir = path.join(tmpDir, 'node-v22.0.0-linux-x64');
  mkdirSync(path.join(fakeNodeDir, 'bin'), { recursive: true });
  writeFileSync(
    path.join(fakeNodeDir, 'bin', 'node'),
    '#!/usr/bin/env sh\necho 0.0.0-smoke\n',
  );
  chmodSync(path.join(fakeNodeDir, 'bin', 'node'), 0o755);

  if (options.withSafeNodeSymlink) {
    mkdirSync(path.join(fakeNodeDir, 'lib'), { recursive: true });
    writeFileSync(path.join(fakeNodeDir, 'lib', 'npm-cli.js'), 'npm cli\n');
    symlinkSync('../lib/npm-cli.js', path.join(fakeNodeDir, 'bin', 'npm'));
  }

  if (options.withEscapingNodeSymlink) {
    const outsideTarget = path.join(tmpDir, 'outside-node-helper.js');
    writeFileSync(outsideTarget, 'outside\n');
    symlinkSync(outsideTarget, path.join(fakeNodeDir, 'bin', 'npm'));
  }

  if (options.withNodeSymlinkCycle) {
    symlinkSync('../bin', path.join(fakeNodeDir, 'bin', 'cycle'));
  }

  const archive = path.join(tmpDir, 'node-v22.0.0-linux-x64.tar.gz');
  execFileSync(
    'tar',
    ['-czf', archive, '-C', tmpDir, path.basename(fakeNodeDir)],
    {
      env: { ...process.env, LC_ALL: 'C' },
      stdio: 'ignore',
    },
  );
  return archive;
}

function createFakeBunArchive(tmpDir, { target = 'linux-x64' } = {}) {
  const fakeBunDir = path.join(
    tmpDir,
    target === 'win-x64' ? 'bun-windows-x64' : 'bun-linux-x64',
  );
  const binary =
    target === 'win-x64'
      ? path.join(fakeBunDir, 'bun.exe')
      : path.join(fakeBunDir, 'bin', 'bun');
  mkdirSync(path.dirname(binary), { recursive: true });
  writeFileSync(binary, '#!/usr/bin/env sh\necho 1.3.14\n');
  chmodSync(binary, 0o755);
  if (target === 'win-x64') {
    const archive = path.join(tmpDir, 'bun-windows-x64.zip');
    createZipForTest(archive, tmpDir, path.basename(fakeBunDir));
    return archive;
  }

  const archive = path.join(tmpDir, 'bun-linux-x64.tar.gz');
  execFileSync(
    'tar',
    ['-czf', archive, '-C', tmpDir, path.basename(fakeBunDir)],
    {
      env: { ...process.env, LC_ALL: 'C' },
      stdio: 'ignore',
    },
  );
  return archive;
}

// 【補足】node 実行ファイルを含まない不正なランタイムアーカイブ（Unix 版 / Windows 版）を作る。
function createBadUnixNodeArchive(tmpDir) {
  const fakeRuntimeDir = path.join(tmpDir, 'not-node');
  mkdirSync(fakeRuntimeDir, { recursive: true });
  writeFileSync(path.join(fakeRuntimeDir, 'README.txt'), 'not node\n');

  const archive = path.join(tmpDir, 'bad-runtime.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', tmpDir, 'not-node'], {
    env: { ...process.env, LC_ALL: 'C' },
    stdio: 'ignore',
  });
  return archive;
}

function createBadWindowsNodeArchive(tmpDir) {
  const fakeRuntimeDir = path.join(tmpDir, 'not-node');
  mkdirSync(fakeRuntimeDir, { recursive: true });
  writeFileSync(path.join(fakeRuntimeDir, 'README.txt'), 'not node\n');

  const archive = path.join(tmpDir, 'bad-runtime.zip');
  createZipForTest(archive, tmpDir, path.basename(fakeRuntimeDir));
  return archive;
}

function createFakeWindowsNodeArchive(tmpDir) {
  const fakeNodeDir = path.join(tmpDir, 'node-v22.0.0-win-x64');
  mkdirSync(fakeNodeDir, { recursive: true });
  writeFileSync(path.join(fakeNodeDir, 'node.exe'), 'fake node.exe\n');

  const archive = path.join(tmpDir, 'node-v22.0.0-win-x64.zip');
  createZipForTest(archive, tmpDir, path.basename(fakeNodeDir));
  return archive;
}

// 【補足】Windows 向けスタンドアロンアーカイブ（qwen.cmd・偽 node.exe・manifest.json）と SHA256SUMS を作る。
function createFakeWindowsStandaloneArchive(tmpDir) {
  const packageRoot = path.join(tmpDir, 'qwen-code');
  const outDir = path.join(tmpDir, 'out');
  mkdirSync(path.join(packageRoot, 'bin'), { recursive: true });
  mkdirSync(path.join(packageRoot, 'node'), { recursive: true });
  mkdirSync(outDir, { recursive: true });

  writeFileSync(
    path.join(packageRoot, 'bin', 'qwen.cmd'),
    ['@echo off', 'echo 0.0.0-smoke', ''].join('\r\n'),
  );
  writeFileSync(path.join(packageRoot, 'node', 'node.exe'), 'fake node.exe\n');
  writeFileSync(
    path.join(packageRoot, 'manifest.json'),
    JSON.stringify({ name: '@qwen-code/qwen-code', target: 'win-x64' }),
  );

  const archive = path.join(outDir, 'qwen-code-win-x64.zip');
  createZipForTest(archive, tmpDir, path.basename(packageRoot));
  writeChecksumFile(outDir, path.basename(archive));
  return archive;
}

// 【補足】インストール済み状態（アンインストーラーのテスト用）をファイル配置だけで再現する。
function createFakeWindowsStandaloneInstall(installRoot) {
  const installDir = path.join(installRoot, 'qwen-code');
  const installBinDir = path.join(installRoot, 'bin');
  mkdirSync(path.join(installDir, 'bin'), { recursive: true });
  mkdirSync(path.join(installDir, 'node'), { recursive: true });
  mkdirSync(installBinDir, { recursive: true });

  writeFileSync(
    path.join(installDir, 'manifest.json'),
    JSON.stringify({ name: '@qwen-code/qwen-code', target: 'win-x64' }),
  );
  writeFileSync(
    path.join(installDir, 'bin', 'qwen.cmd'),
    ['@echo off', 'echo 0.0.0-smoke', ''].join('\r\n'),
  );
  writeFileSync(path.join(installDir, 'node', 'node.exe'), 'fake node.exe\n');
  writeFileSync(
    path.join(installBinDir, 'qwen.cmd'),
    ['@echo off', `"${path.join(installDir, 'bin', 'qwen.cmd')}" %*`, ''].join(
      '\r\n',
    ),
  );
}

// 【補足】npm フォールバックのテスト用に、偽の node.cmd / npm.cmd / qwen.cmd を作る。
// npm install の引数は QWEN_FAKE_NPM_LOG に書き出され、テストから検査できる。
function createFakeWindowsNpmTools(fakeBin) {
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(
    path.join(fakeBin, 'node.cmd'),
    ['@echo off', 'if "%~1"=="-p" echo 22.0.0', 'exit /b 0', ''].join('\r\n'),
  );
  writeFileSync(
    path.join(fakeBin, 'npm.cmd'),
    [
      '@echo off',
      'if "%~1"=="-v" echo 10.0.0 & exit /b 0',
      'if "%~1"=="prefix" echo %QWEN_FAKE_NPM_PREFIX% & exit /b 0',
      'if "%~1"=="install" echo %* > "%QWEN_FAKE_NPM_LOG%" & exit /b 0',
      'exit /b 0',
      '',
    ].join('\r\n'),
  );
  writeFileSync(
    path.join(fakeBin, 'qwen.cmd'),
    ['@echo off', 'echo 0.0.0-npm', ''].join('\r\n'),
  );
}

function createFakeWindowsCurlCommand(fakeBin) {
  mkdirSync(fakeBin, { recursive: true });
  const outputPath = path.join(fakeBin, 'curl.cmd');
  writeFileSync(
    outputPath,
    [
      '@echo off',
      'setlocal EnableExtensions EnableDelayedExpansion',
      'set "destination="',
      'set "url="',
      ':parse_args',
      'if "%~1"=="" goto done_parse',
      'set "arg=%~1"',
      'if "!arg:~0,1!"=="-" (',
      '  if /i "!arg!"=="-o" (',
      '    set "destination=%~2"',
      '    shift',
      '    shift',
      '    goto parse_args',
      '  )',
      '  if /i "!arg!"=="--output" (',
      '    set "destination=%~2"',
      '    shift',
      '    shift',
      '    goto parse_args',
      '  )',
      '  if not "!arg:~0,2!"=="--" if /i "!arg:~-1!"=="o" (',
      '    set "destination=%~2"',
      '    shift',
      '    shift',
      '    goto parse_args',
      '  )',
      '  shift',
      '  goto parse_args',
      ')',
      'if /i "!arg:~0,4!"=="http" set "url=!arg!"',
      'shift',
      'goto parse_args',
      ':done_parse',
      '>>"%QWEN_FAKE_CURL_LOG%" echo(!url!',
      'if "!url!"=="" echo missing url or destination 1>&2 & exit /b 2',
      'if "!destination!"=="" echo missing url or destination 1>&2 & exit /b 2',
      'echo(!url! | findstr /I /C:"/releases/qwen-code/latest/VERSION" >nul && (',
      '  > "!destination!" echo 0.0.0',
      '  exit /b 0',
      ')',
      'echo(!url! | findstr /I /C:"/releases/qwen-code/v0.0.0/qwen-code-win-x64.zip" >nul && (',
      '  copy /Y "%QWEN_FAKE_ARCHIVE%" "!destination!" >nul',
      '  exit /b 0',
      ')',
      'echo(!url! | findstr /I /C:"/releases/qwen-code/v0.0.0/SHA256SUMS" >nul && (',
      '  copy /Y "%QWEN_FAKE_SHA256SUMS%" "!destination!" >nul',
      '  exit /b 0',
      ')',
      'echo unexpected url: !url! 1>&2',
      'exit /b 22',
      '',
    ].join('\r\n'),
  );
  return outputPath;
}

// 【補足】Windows では環境変数名の大文字小文字が揺れる（PATH / Path）ため、既存のキー名を探し、
// PATH・Path・実際のキー名のすべてに同じ値を設定した env 断片を返す。
function prependWindowsPath(directory) {
  const pathKey =
    Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ||
    'Path';
  const value = `${directory};${process.env[pathKey] || ''}`;
  return {
    PATH: value,
    Path: value,
    [pathKey]: value,
  };
}

// 【補足】zip の作成／展開。Windows では PowerShell の Compress-Archive / Expand-Archive、
// それ以外では zip / unzip コマンドを使う。パスは環境変数で渡し、引数のクォート問題を避けている。
function createZipForTest(archive, cwd, entry) {
  if (process.platform === 'win32') {
    execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        'Compress-Archive -LiteralPath $env:QWEN_TEST_ZIP_ENTRY -DestinationPath $env:QWEN_TEST_ZIP_ARCHIVE -Force',
      ],
      {
        env: {
          ...process.env,
          QWEN_TEST_ZIP_ENTRY: path.join(cwd, entry),
          QWEN_TEST_ZIP_ARCHIVE: archive,
        },
        stdio: 'ignore',
      },
    );
    return;
  }

  execFileSync('zip', ['-qr', archive, entry], {
    cwd,
    stdio: 'ignore',
  });
}

function extractZipForTest(archive, destination) {
  if (process.platform === 'win32') {
    execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        'Expand-Archive -LiteralPath $env:QWEN_TEST_ZIP_ARCHIVE -DestinationPath $env:QWEN_TEST_ZIP_DESTINATION -Force',
      ],
      {
        env: {
          ...process.env,
          QWEN_TEST_ZIP_ARCHIVE: archive,
          QWEN_TEST_ZIP_DESTINATION: destination,
        },
        stdio: 'ignore',
      },
    );
    return;
  }

  execFileSync('unzip', ['-q', archive, '-d', destination], {
    stdio: 'ignore',
  });
}

// 【補足】create-standalone-package.js を子プロセスで実行し、偽ランタイムからアーカイブを作る中心ヘルパー。
// 戻り値は生成されたアーカイブのパス（例: out/qwen-code-linux-x64.tar.gz、Bun なら -opentui-preview 付き）。
// 第 3 引数で native-modules-dir、追加の環境変数、ターゲット、ランタイム（node/bun）を指定できる。
function packageFakeStandalone(
  tmpDir,
  nodeArchiveOptions = {},
  {
    nativeModulesDir,
    env,
    target = 'linux-x64',
    nodeArchive,
    runtime = 'node',
  } = {},
) {
  const outDir = path.join(tmpDir, 'out');
  mkdirSync(outDir, { recursive: true });
  const args = [
    'scripts/create-standalone-package.js',
    '--target',
    target,
    '--node-archive',
    nodeArchive ||
      (runtime === 'bun'
        ? createFakeBunArchive(tmpDir)
        : createFakeNodeArchive(tmpDir, nodeArchiveOptions)),
    '--out-dir',
    outDir,
    '--version',
    '0.0.0-smoke',
  ];
  if (nativeModulesDir) {
    args.push('--native-modules-dir', nativeModulesDir);
  }
  if (runtime === 'bun') args.push('--runtime', runtime);
  execFileSync('node', args, {
    stdio: 'pipe',
    env: { ...process.env, ...env },
  });
  const extension = target === 'win-x64' ? 'zip' : 'tar.gz';
  const flavor = runtime === 'bun' ? '-opentui-preview' : '';
  return path.join(outDir, `qwen-code-${target}${flavor}.${extension}`);
}

function createFakeClipboardModules(tmpDir, nativePackages) {
  const modulesDir = path.join(tmpDir, 'clipboard-modules');
  const clipboardDir = path.join(modulesDir, '@teddyzhu', 'clipboard');
  mkdirSync(clipboardDir, { recursive: true });
  writeFileSync(
    path.join(clipboardDir, 'package.json'),
    JSON.stringify({ name: '@teddyzhu/clipboard', version: '0.0.5' }),
  );
  writeFileSync(path.join(clipboardDir, 'index.js'), 'module.exports = {};\n');

  for (const packageName of nativePackages) {
    const packageDir = path.join(modulesDir, packageName);
    const binaryName = packageName.replace(
      '@teddyzhu/clipboard-',
      'clipboard.',
    );
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(
      path.join(packageDir, 'package.json'),
      JSON.stringify({ name: packageName, version: '0.0.5' }),
    );
    writeFileSync(path.join(packageDir, `${binaryName}.node`), 'native\n');
  }

  return modulesDir;
}

// The clipboard packages are mandatory for --native-modules-dir, and the
// node-pty prebuild comes from the same directory, so both live here. The
// .pdb files model the win-x64 prebuild package's payload. `prebuildDirName`
// is the prebuildify platform-arch name, which differs from the target name on
// Windows: --target win-x64 stages node-pty-win32-x64/prebuilds/win32-x64.
//
// 日本語
// クリップボードのパッケージは --native-modules-dir 使用時に必須で、node-pty の prebuild も同じ
// ディレクトリから取るので、両方ここで作る。.pdb ファイルは win-x64 の prebuild パッケージの中身を
// 模したもの。`prebuildDirName` は prebuildify の「プラットフォーム-アーキテクチャ」名で、Windows では
// ターゲット名と異なる: --target win-x64 なら node-pty-win32-x64/prebuilds/win32-x64 に配置する。
function createFakeNodePtyModules(
  tmpDir,
  {
    prebuildDirName = 'linux-x64',
    clipboard = '@teddyzhu/clipboard-linux-x64-gnu',
  } = {},
) {
  const modulesDir = createFakeClipboardModules(tmpDir, [clipboard]);
  const wrapperDir = path.join(modulesDir, '@lydell', 'node-pty');
  const prebuildPackageDir = path.join(
    modulesDir,
    '@lydell',
    `node-pty-${prebuildDirName}`,
  );
  const prebuildDir = path.join(
    prebuildPackageDir,
    'prebuilds',
    prebuildDirName,
  );

  mkdirSync(path.join(wrapperDir, 'lib'), { recursive: true });
  writeFileSync(
    path.join(wrapperDir, 'package.json'),
    JSON.stringify({ name: '@lydell/node-pty', version: '1.2.0-beta.10' }),
  );
  writeFileSync(
    path.join(wrapperDir, 'lib', 'index.js'),
    'module.exports = {};\n',
  );

  mkdirSync(prebuildDir, { recursive: true });
  writeFileSync(
    path.join(prebuildPackageDir, 'package.json'),
    JSON.stringify({
      name: `@lydell/node-pty-${prebuildDirName}`,
      version: '1.2.0-beta.10',
    }),
  );
  writeFileSync(path.join(prebuildDir, 'pty.node'), 'native\n');
  writeFileSync(path.join(prebuildDir, 'pty.pdb'), 'debug symbols\n');
  writeFileSync(path.join(prebuildDir, 'conpty.pdb'), 'debug symbols\n');

  return modulesDir;
}

// createFakeNodePtyModules minus the addon, so the packager sees a staged dir
// with valid clipboard packages but no prebuild to copy. Dropping only pty.node
// matters: copyClipboardAddon runs first and hard-fails on a staged dir that
// lacks them, while hasNativePrebuild() keys off a .node entry, so the leftover
// .pdb files do not satisfy it.
//
// 日本語
// createFakeNodePtyModules からアドオンだけを抜いたもの。梱包処理からは「正しいクリップボード
// パッケージはあるが、コピーすべき prebuild が無い」配置ディレクトリに見える。pty.node だけを消す
// のが重要: copyClipboardAddon が先に走り、クリップボードパッケージが無い配置では即座に失敗する一方、
// hasNativePrebuild() は .node ファイルの有無で判定するので、残った .pdb ではそれを満たさない。
function createFakeNodePtyModulesWithoutAddon(tmpDir, options = {}) {
  const { prebuildDirName = 'linux-x64' } = options;
  const modulesDir = createFakeNodePtyModules(tmpDir, options);
  rmSync(
    path.join(
      modulesDir,
      '@lydell',
      `node-pty-${prebuildDirName}`,
      'prebuilds',
      prebuildDirName,
      'pty.node',
    ),
  );
  return modulesDir;
}

// 【補足】Unix インストーラー／アンインストーラーを bash で実行する。HOME と QWEN_INSTALL_ROOT を
// 一時ディレクトリに向ける。失敗時は stdout/stderr を例外メッセージに含め、原因を読みやすくする。
function runUnixInstaller(
  archive,
  installRoot,
  home,
  method = 'standalone',
  extraEnv = {},
) {
  mkdirSync(home, { recursive: true });
  try {
    return execFileSync(
      'bash',
      [
        'scripts/installation/install-qwen-standalone.sh',
        '--method',
        method,
        '--archive',
        archive,
        '--source',
        'smoke',
      ],
      {
        env: {
          ...process.env,
          HOME: home,
          QWEN_INSTALL_ROOT: installRoot,
          ...extraEnv,
        },
        stdio: 'pipe',
      },
    );
  } catch (error) {
    const processError = error;
    throw new Error(
      [
        processError.message,
        processError.stdout?.toString() || '',
        processError.stderr?.toString() || '',
      ].join('\n'),
    );
  }
}

function runUnixUninstaller(installRoot, home, extraEnv = {}) {
  mkdirSync(home, { recursive: true });
  try {
    return execFileSync(
      'bash',
      ['scripts/installation/uninstall-qwen-standalone.sh'],
      {
        env: {
          ...process.env,
          HOME: home,
          QWEN_INSTALL_ROOT: installRoot,
          ...extraEnv,
        },
        stdio: 'pipe',
      },
    );
  } catch (error) {
    const processError = error;
    throw new Error(
      [
        processError.message,
        processError.stdout?.toString() || '',
        processError.stderr?.toString() || '',
      ].join('\n'),
    );
  }
}

// 【補足】Windows では cmd.exe の call でバッチを実行し、USERPROFILE を一時ディレクトリに向ける。
function runWindowsInstaller(
  archive,
  installRoot,
  home,
  method = 'standalone',
  extraEnv = {},
) {
  mkdirSync(home, { recursive: true });
  try {
    return runWindowsCommand(
      [
        `call "${path.resolve('scripts/installation/install-qwen-standalone.bat')}"`,
        '--method',
        method,
        '--archive',
        `"${archive}"`,
        '--source',
        'smoke',
      ].join(' '),
      {
        USERPROFILE: home,
        QWEN_INSTALL_ROOT: installRoot,
        ...extraEnv,
      },
    );
  } catch (error) {
    const processError = error;
    throw new Error(
      [
        processError.message,
        processError.stdout?.toString() || '',
        processError.stderr?.toString() || '',
      ].join('\n'),
    );
  }
}

function runWindowsCommand(command, env = {}) {
  const prepared = prepareWindowsCommand(command, env);
  try {
    return execFileSync(
      process.env.ComSpec || 'cmd.exe',
      ['/d', '/c', prepared.command],
      {
        env: {
          ...prepared.env,
        },
        stdio: 'pipe',
        // cmd.exe parses the command string itself; preserve quoted paths.
        // cmd.exe はコマンド文字列を自分で解析するので、クォートされたパスをそのまま渡す。
        windowsVerbatimArguments: true,
      },
    );
  } catch (error) {
    const processError = error;
    throw new Error(
      [
        processError.message,
        processError.stdout?.toString() || '',
        processError.stderr?.toString() || '',
      ].join('\n'),
    );
  }
}

function runWindowsPowerShellScript(scriptPath, args = [], env = {}) {
  try {
    return execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        path.resolve(scriptPath),
        ...args,
      ],
      {
        env: {
          ...process.env,
          ...env,
        },
        stdio: 'pipe',
      },
    );
  } catch (error) {
    const processError = error;
    throw new Error(
      [
        processError.message,
        processError.stdout?.toString() || '',
        processError.stderr?.toString() || '',
      ].join('\n'),
    );
  }
}

// 【補足】env オプションでは確実に上書きできないため、コマンド先頭の set で注入する環境変数の一覧。
const WINDOWS_COMMAND_ENV_OVERRIDES = [
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_ARCHITEW6432',
  'PSModulePath',
];

function prepareWindowsCommand(command, env = {}, baseEnv = process.env) {
  // USERPROFILE does not isolate the account's persistent registry PATH.
  // USERPROFILE を変えても、アカウントのレジストリに保存された永続 PATH は分離できない。
  // 【補足】そのため QWEN_NO_MODIFY_PATH=1 を常に付け、テストで実ユーザーの PATH を書き換えないようにする。
  const commandEnv = { ...baseEnv, QWEN_NO_MODIFY_PATH: '1', ...env };
  const commandPrefix = [];

  for (const key of WINDOWS_COMMAND_ENV_OVERRIDES) {
    if (!Object.prototype.hasOwnProperty.call(env, key)) {
      continue;
    }

    for (const existingKey of Object.keys(commandEnv)) {
      if (existingKey.toLowerCase() === key.toLowerCase()) {
        delete commandEnv[existingKey];
      }
    }
    commandPrefix.push(`set "${key}=${env[key] ?? ''}"`);
  }

  return {
    command: [...commandPrefix, command].join(' && '),
    env: commandEnv,
  };
}

// 【補足】action が例外を投げればそのメッセージを返し、投げなければ「失敗するはず」としてテストを落とす。
function captureFailure(action) {
  try {
    action();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('Expected command to fail.');
}

// 【補足】失敗したインストールが中途半端なファイル（.new / .old、ラッパー、source.json）を残していないことを確認する。
function expectNoStandaloneInstallSideEffects(installRoot, home) {
  const installDir = path.join(installRoot, 'qwen-code');
  const wrapper = path.join(installRoot, 'bin', 'qwen.cmd');
  const unexpectedPaths = [
    installDir,
    `${installDir}.new`,
    `${installDir}.old`,
    wrapper,
    `${wrapper}.new`,
    path.join(installDir, 'bin', 'qwen.cmd'),
    path.join(installDir, 'node', 'node.exe'),
    path.join(home, '.qwen', 'source.json'),
  ];
  for (const unexpectedPath of unexpectedPaths) {
    expect(existsSync(unexpectedPath), unexpectedPath).toBe(false);
  }
}

// 【補足】バッチファイルから「:ラベル」行から次のラベル直前までのサブルーチン本文を切り出す。
// 特定のルーチン内に処理があることを、ファイル全体ではなく範囲を絞って検査するために使う。
function readBatchRoutine(script, label) {
  const normalized = script.replaceAll('\r\n', '\n');
  const marker = `:${label}\n`;
  const labelMatch = new RegExp(`(?:^|\\n)${marker}`).exec(normalized);
  if (!labelMatch) throw new Error(`Batch label not found: ${label}`);
  const start = labelMatch.index + (labelMatch[0].startsWith('\n') ? 1 : 0);
  const rest = normalized.slice(start + marker.length);
  const nextLabel = /\n:[A-Za-z0-9_]+\n/.exec(rest);
  if (!nextLabel) throw new Error(`Next batch label not found after: ${label}`);
  return normalized.slice(start, start + marker.length + nextLabel.index);
}

// 【補足】攻撃を模した不正アーカイブを作る: bin/qwen が /usr/bin/env へのシンボリックリンクになっているもの。
function createSymlinkStandaloneArchive(tmpDir) {
  const packageRoot = path.join(tmpDir, 'malicious', 'qwen-code');
  mkdirSync(path.join(packageRoot, 'bin'), { recursive: true });
  mkdirSync(path.join(packageRoot, 'node', 'bin'), { recursive: true });
  symlinkSync('/usr/bin/env', path.join(packageRoot, 'bin', 'qwen'));
  writeFileSync(
    path.join(packageRoot, 'node', 'bin', 'node'),
    '#!/usr/bin/env sh\necho 0.0.0-smoke\n',
  );
  chmodSync(path.join(packageRoot, 'node', 'bin', 'node'), 0o755);
  writeFileSync(
    path.join(packageRoot, 'manifest.json'),
    JSON.stringify({ name: '@qwen-code/qwen-code', target: 'linux-x64' }),
  );

  const outDir = path.join(tmpDir, 'out');
  mkdirSync(outDir, { recursive: true });
  const archive = path.join(outDir, 'qwen-code-linux-x64.tar.gz');
  execFileSync(
    'tar',
    ['-czf', archive, '-C', path.dirname(packageRoot), 'qwen-code'],
    {
      env: { ...process.env, LC_ALL: 'C' },
      stdio: 'ignore',
    },
  );
  writeChecksumFile(outDir, path.basename(archive));
  return archive;
}

// 【補足】「../qwen-slip」というエントリを含み、展開先の外へ書き込もうとする（パストラバーサル）zip を作る。
function createTraversalStandaloneArchive(tmpDir) {
  const maliciousRoot = path.join(tmpDir, 'malicious');
  const packageRoot = path.join(maliciousRoot, 'qwen-code');
  mkdirSync(path.join(packageRoot, 'bin'), { recursive: true });
  mkdirSync(path.join(packageRoot, 'node', 'bin'), { recursive: true });
  writeFileSync(
    path.join(packageRoot, 'bin', 'qwen'),
    '#!/usr/bin/env sh\necho 0.0.0-smoke\n',
  );
  chmodSync(path.join(packageRoot, 'bin', 'qwen'), 0o755);
  writeFileSync(
    path.join(packageRoot, 'node', 'bin', 'node'),
    '#!/usr/bin/env sh\necho 0.0.0-smoke\n',
  );
  chmodSync(path.join(packageRoot, 'node', 'bin', 'node'), 0o755);
  writeFileSync(
    path.join(packageRoot, 'manifest.json'),
    JSON.stringify({ name: '@qwen-code/qwen-code', target: 'linux-x64' }),
  );
  writeFileSync(path.join(tmpDir, 'qwen-slip'), 'path traversal\n');

  const outDir = path.join(tmpDir, 'out');
  mkdirSync(outDir, { recursive: true });
  const archive = path.join(outDir, 'qwen-code-linux-x64.zip');
  execFileSync('zip', ['-qr', archive, 'qwen-code', '../qwen-slip'], {
    cwd: maliciousRoot,
    stdio: 'ignore',
  });
  writeChecksumFile(outDir, path.basename(archive));
  return archive;
}

// 【補足】以下は SHA256SUMS を作るヘルパー。実ファイルのハッシュを計算して「<hash>  <name>」形式で書く。
// placeholderChecksumContent は URL 検証テスト用に、「<名前>\n」という本文のハッシュを並べた内容を返す。
function writeChecksumFile(outDir, archiveName) {
  const archive = path.join(outDir, archiveName);
  const hash = crypto
    .createHash('sha256')
    .update(readFileSync(archive))
    .digest('hex');
  writeFileSync(path.join(outDir, 'SHA256SUMS'), `${hash}  ${archiveName}\n`);
}

function writeStandaloneReleaseAssets(outDir, archiveNames) {
  mkdirSync(outDir, { recursive: true });
  for (const assetName of archiveNames) {
    writeFileSync(path.join(outDir, assetName), `${assetName}\n`);
  }
  writeStandaloneReleaseChecksums(outDir, archiveNames);
}

function writeStandaloneReleaseChecksums(outDir, archiveNames) {
  const lines = archiveNames.map((assetName) => {
    const filePath = path.join(outDir, assetName);
    const hash = existsSync(filePath)
      ? crypto.createHash('sha256').update(readFileSync(filePath)).digest('hex')
      : 'a'.repeat(64);
    return `${hash}  ${assetName}`;
  });
  writeFileSync(path.join(outDir, 'SHA256SUMS'), `${lines.join('\n')}\n`);
}

function placeholderChecksumContent(archiveNames) {
  return `${archiveNames
    .map(
      (assetName) =>
        `${crypto
          .createHash('sha256')
          .update(`${assetName}\n`)
          .digest('hex')}  ${assetName}`,
    )
    .join('\n')}\n`;
}

// 【補足】文字列を正規表現に埋め込むため、特殊文字をエスケープする。
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
