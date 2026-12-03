#!/usr/bin/env node

/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テレメトリ用スクリプト（scripts/local_telemetry.js、
// scripts/telemetry_gcp.js）が共有するユーティリティ集。
// - 出力先ディレクトリ（OTEL_DIR / BIN_DIR）の算出
// - GitHub Releases からの otelcol-contrib / Jaeger バイナリのダウンロードと展開（ensureBinary）
// - ポートが開くまでの待機（waitForPort）
// - ワークスペース設定 .qwen/settings.json のテレメトリ項目の有効化・復元（manageTelemetrySettings）
// - Ctrl+C や終了時の後始末（registerCleanup）
// HTTP 取得は Node の fetch ではなく curl コマンドを子プロセスで呼んで行っている。
import path from 'node:path';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { bootstrapHomeEnv, resolvePath } from './lib/qwen-home-bootstrap.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const projectRoot = path.resolve(__dirname, '..');

bootstrapHomeEnv();

/**
 * Generates a unique hash for a project based on its root path.
 * On Windows, paths are case-insensitive, so we normalize to lowercase
 * to ensure the same physical path always produces the same hash.
 * This logic must match getProjectHash() in packages/core/src/utils/paths.ts
 *
 * 日本語
 * プロジェクトのルートパスから一意なハッシュを生成する。
 * Windows ではパスの大文字小文字を区別しないので、小文字に正規化して、
 * 同じ物理パスが常に同じハッシュになるようにする。
 * このロジックは packages/core/src/utils/paths.ts の getProjectHash() と一致させること
 * （【補足】一致しないと、CLI 本体が使う一時ディレクトリとこのスクリプトの出力先がずれる）。
 */
function getProjectHash(projectRoot) {
  // On Windows, normalize path to lowercase for case-insensitive matching
  // （Windows では大文字小文字を区別しない一致のため、パスを小文字に正規化する）
  const normalizedPath =
    os.platform() === 'win32' ? projectRoot.toLowerCase() : projectRoot;
  return crypto.createHash('sha256').update(normalizedPath).digest('hex');
}

const projectHash = getProjectHash(projectRoot);

// Runtime base directory for ephemeral data (tmp, otel, etc.)
// Priority: QWEN_RUNTIME_DIR > QWEN_HOME > ~/.qwen
// （一時的なデータ（tmp、otel など）を置くランタイムの基準ディレクトリ。
// 優先順位: QWEN_RUNTIME_DIR > QWEN_HOME > ~/.qwen）
function getRuntimeBaseDir() {
  const runtimeDir = process.env.QWEN_RUNTIME_DIR;
  if (runtimeDir) {
    return resolvePath(runtimeDir);
  }
  const homeEnv = process.env.QWEN_HOME;
  if (homeEnv) {
    return resolvePath(homeEnv);
  }
  return path.join(os.homedir(), '.qwen');
}

// Project-level .qwen directory in the workspace
// （ワークスペース内のプロジェクト単位の .qwen ディレクトリ）
const WORKSPACE_QWEN_DIR = path.join(projectRoot, '.qwen');

// Telemetry artifacts are stored in a hashed directory under the runtime dir
// （テレメトリの成果物は、ランタイムディレクトリ配下のハッシュ名ディレクトリに保存する。
// 例: ~/.qwen/tmp/<projectHash>/otel。BIN_DIR はダウンロードしたバイナリの置き場）
export const OTEL_DIR = path.join(
  getRuntimeBaseDir(),
  'tmp',
  projectHash,
  'otel',
);
export const BIN_DIR = path.join(OTEL_DIR, 'bin');

// Workspace settings remain in the project's .gemini directory
// （ワークスペース設定はプロジェクトの .gemini ディレクトリに残る）
// 【注意: 実装との差異】コメントは .gemini と書いているが、実装は .qwen/settings.json を使う
// （Gemini CLI からのフォーク時の名残）。
export const WORKSPACE_SETTINGS_FILE = path.join(
  WORKSPACE_QWEN_DIR,
  'settings.json',
);

// 【補足】curl で URL（主に GitHub API）から JSON を取得して返す同期関数。一時ファイルに保存して
// 読み、finally で必ず削除する。GitHub API は User-Agent ヘッダーを必須とするため付けている。
export function getJson(url) {
  const tmpFile = path.join(
    os.tmpdir(),
    `qwen-code-releases-${Date.now()}.json`,
  );
  try {
    const result = spawnSync(
      'curl',
      ['-sL', '-H', 'User-Agent: qwen-code-dev-script', '-o', tmpFile, url],
      { stdio: 'pipe', encoding: 'utf-8' },
    );
    if (result.status !== 0) {
      throw new Error(result.stderr);
    }
    const content = fs.readFileSync(tmpFile, 'utf-8');
    return JSON.parse(content);
  } catch (e) {
    console.error(`Failed to fetch or parse JSON from ${url}`);
    throw e;
  } finally {
    if (fs.existsSync(tmpFile)) {
      fs.unlinkSync(tmpFile);
    }
  }
}

// 【補足】curl でファイルをダウンロードする。-f で HTTP エラー時に失敗扱い、-L でリダイレクト追従。
export function downloadFile(url, dest) {
  try {
    const result = spawnSync('curl', ['-fL', '-sS', '-o', dest, url], {
      stdio: 'pipe',
      encoding: 'utf-8',
    });
    if (result.status !== 0) {
      throw new Error(result.stderr);
    }
    return dest;
  } catch (e) {
    console.error(`Failed to download file from ${url}`);
    throw e;
  }
}

// 【補足】ディレクトリを再帰的に探索し、filter(ファイル名) が true になる最初のファイルの
// フルパスを返す（見つからなければ null）。展開したアーカイブ内の実行ファイル探しに使う。
export function findFile(startPath, filter) {
  if (!fs.existsSync(startPath)) {
    return null;
  }
  const files = fs.readdirSync(startPath);
  for (const file of files) {
    const filename = path.join(startPath, file);
    const stat = fs.lstatSync(filename);
    if (stat.isDirectory()) {
      const result = findFile(filename, filter);
      if (result) return result;
    } else if (filter(file)) {
      return filename;
    }
  }
  return null;
}

export function fileExists(filePath) {
  return fs.existsSync(filePath);
}

export function readJsonFile(filePath) {
  if (!fileExists(filePath)) {
    return {};
  }
  const content = fs.readFileSync(filePath, 'utf-8');
  try {
    return JSON.parse(content);
  } catch (e) {
    console.error(`Error parsing JSON from ${filePath}: ${e.message}`);
    return {};
  }
}

export function writeJsonFile(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

// 【補足】ファイルを移動する。一時ディレクトリと保存先が別のファイルシステムにあると rename は
// EXDEV エラーになるので、その場合だけ「コピー → rename → 元を削除」で代替する。
export function moveBinary(source, destination) {
  try {
    fs.renameSync(source, destination);
  } catch (error) {
    if (error.code !== 'EXDEV') {
      throw error;
    }
    // Handle a cross-device error: copy-to-temp-then-rename.
    // （デバイスをまたぐ移動のエラーへの対処: 一時ファイルにコピーしてから rename する）
    const destDir = path.dirname(destination);
    const destFile = path.basename(destination);
    const tempDest = path.join(destDir, `${destFile}.tmp`);

    try {
      fs.copyFileSync(source, tempDest);
      fs.renameSync(tempDest, destination);
    } catch (moveError) {
      // If copy or rename fails, clean up the intermediate temp file.
      // （コピーか rename が失敗したら、途中の一時ファイルを片付ける）
      if (fs.existsSync(tempDest)) {
        fs.unlinkSync(tempDest);
      }
      throw moveError;
    }
    fs.unlinkSync(source);
  }
}

// 【補足】localhost の指定ポートへ TCP 接続を試み、成功したら resolve する Promise を返す。
// 失敗したら 500ms 後に再試行し、timeout（既定 10 秒）を超えたら reject。
// Collector などの起動完了を「ポートが開いたか」で判定するために使う。
export function waitForPort(port, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const startTime = Date.now();
    const tryConnect = () => {
      const socket = new net.Socket();
      socket.once('connect', () => {
        socket.end();
        resolve();
      });
      socket.once('error', (_) => {
        if (Date.now() - startTime > timeout) {
          reject(new Error(`Timeout waiting for port ${port} to open.`));
        } else {
          setTimeout(tryConnect, 500);
        }
      });
      socket.connect(port, 'localhost');
    };
    tryConnect();
  });
}

// 【補足】実行ファイルが BIN_DIR になければ GitHub Releases から取得して設置し、そのパスを返す。
// 1. 既にあればそのまま返す（2 回目以降はダウンロードしない）。
// 2. OS/アーキテクチャ名を GitHub のアセット命名規則（windows / amd64 など）に合わせる。
// 3. Jaeger の場合: 全リリースを取得し、プレリリースを除いてバージョン降順に並べ、
//    'jaeger-2.' で始まる該当プラットフォーム用アセットを持つ最新リリースを選ぶ（v2 系に限定）。
//    それ以外: latest リリースから assetNameCallback で組み立てた名前のアセットを探す。
// 4. 一時ディレクトリにダウンロードして unzip / tar で展開し、中から実行ファイルを探して BIN_DIR へ移動。
// 5. Windows 以外では実行権限（755）を付ける。一時ディレクトリは finally で必ず削除する。
// Windows on ARM64 向けの Jaeger は配布がないので null を返してスキップする。
export async function ensureBinary(
  executableName,
  repo,
  assetNameCallback,
  binaryNameInArchive,
  isJaeger = false,
) {
  const executablePath = path.join(BIN_DIR, executableName);
  if (fileExists(executablePath)) {
    console.log(`✅ ${executableName} already exists at ${executablePath}`);
    return executablePath;
  }

  console.log(`🔍 ${executableName} not found. Downloading from ${repo}...`);

  const platform = process.platform === 'win32' ? 'windows' : process.platform;
  const arch = process.arch === 'x64' ? 'amd64' : process.arch;
  const ext = platform === 'windows' ? 'zip' : 'tar.gz';

  if (isJaeger && platform === 'windows' && arch === 'arm64') {
    console.warn(
      `⚠️ Jaeger does not have a release for Windows on ARM64. Skipping.`,
    );
    return null;
  }

  let release;
  let asset;

  if (isJaeger) {
    console.log(`🔍 Finding latest Jaeger v2+ asset...`);
    const releases = getJson(`https://api.github.com/repos/${repo}/releases`);
    const sortedReleases = releases
      .filter((r) => !r.prerelease && r.tag_name.startsWith('v'))
      .sort((a, b) => {
        const aVersion = a.tag_name.substring(1).split('.').map(Number);
        const bVersion = b.tag_name.substring(1).split('.').map(Number);
        for (let i = 0; i < Math.max(aVersion.length, bVersion.length); i++) {
          if ((aVersion[i] || 0) > (bVersion[i] || 0)) return -1;
          if ((aVersion[i] || 0) < (bVersion[i] || 0)) return 1;
        }
        return 0;
      });

    for (const r of sortedReleases) {
      const expectedSuffix =
        platform === 'windows'
          ? `-${platform}-${arch}.zip`
          : `-${platform}-${arch}.tar.gz`;
      const foundAsset = r.assets.find(
        (a) =>
          a.name.startsWith('jaeger-2.') && a.name.endsWith(expectedSuffix),
      );

      if (foundAsset) {
        release = r;
        asset = foundAsset;
        console.log(
          `⬇️  Found ${asset.name} in release ${r.tag_name}, downloading...`,
        );
        break;
      }
    }
    if (!asset) {
      throw new Error(
        `Could not find a suitable Jaeger v2 asset for platform ${platform}/${arch}.`,
      );
    }
  } else {
    release = getJson(`https://api.github.com/repos/${repo}/releases/latest`);
    const version = release.tag_name.startsWith('v')
      ? release.tag_name.substring(1)
      : release.tag_name;
    const assetName = assetNameCallback(version, platform, arch, ext);
    asset = release.assets.find((a) => a.name === assetName);
    if (!asset) {
      throw new Error(
        `Could not find a suitable asset for ${repo} (version ${version}) on platform ${platform}/${arch}. Searched for: ${assetName}`,
      );
    }
  }

  const downloadUrl = asset.browser_download_url;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-code-telemetry-'));
  const archivePath = path.join(tmpDir, asset.name);

  try {
    console.log(`⬇️  Downloading ${asset.name}...`);
    downloadFile(downloadUrl, archivePath);
    console.log(`📦 Extracting ${asset.name}...`);

    const actualExt = asset.name.endsWith('.zip') ? 'zip' : 'tar.gz';

    let result;
    if (actualExt === 'zip') {
      result = spawnSync('unzip', ['-o', archivePath, '-d', tmpDir], {
        stdio: 'pipe',
        encoding: 'utf-8',
      });
    } else {
      result = spawnSync('tar', ['-xzf', archivePath, '-C', tmpDir], {
        stdio: 'pipe',
        encoding: 'utf-8',
      });
    }
    if (result.status !== 0) {
      throw new Error(result.stderr);
    }

    const nameToFind = binaryNameInArchive || executableName;
    const foundBinaryPath = findFile(tmpDir, (file) => {
      if (platform === 'windows') {
        return file === `${nameToFind}.exe`;
      }
      return file === nameToFind;
    });

    if (!foundBinaryPath) {
      throw new Error(
        `Could not find binary "${nameToFind}" in extracted archive at ${tmpDir}. Contents: ${fs.readdirSync(tmpDir).join(', ')}`,
      );
    }

    moveBinary(foundBinaryPath, executablePath);

    if (platform !== 'windows') {
      fs.chmodSync(executablePath, '755');
    }

    console.log(`✅ ${executableName} installed at ${executablePath}`);
    return executablePath;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (fs.existsSync(archivePath)) {
      fs.unlinkSync(archivePath);
    }
  }
}

// 【補足】ワークスペース設定（.qwen/settings.json）のテレメトリ項目を書き換える。
// - enable=true: telemetry.enabled=true、otlpEndpoint と target を設定し、sandbox=false にする
//   （サンドボックス（コンテナ）内からは localhost の Collector に届かないため【推測】）。
// - enable=false: これらの項目を削除し、originalSandboxSettingToRestore が渡されていれば sandbox を元に戻す。
// 変更があったときだけファイルに書き込む。戻り値は変更前の sandbox 設定（後で復元するため）。
export function manageTelemetrySettings(
  enable,
  oTelEndpoint = 'http://localhost:4317',
  target = 'local',
  originalSandboxSettingToRestore,
) {
  const workspaceSettings = readJsonFile(WORKSPACE_SETTINGS_FILE);
  const currentSandboxSetting = workspaceSettings.sandbox;
  let settingsModified = false;

  if (typeof workspaceSettings.telemetry !== 'object') {
    workspaceSettings.telemetry = {};
  }

  if (enable) {
    if (workspaceSettings.telemetry.enabled !== true) {
      workspaceSettings.telemetry.enabled = true;
      settingsModified = true;
      console.log('⚙️  Enabled telemetry in workspace settings.');
    }
    if (workspaceSettings.sandbox !== false) {
      workspaceSettings.sandbox = false;
      settingsModified = true;
      console.log('✅ Disabled sandbox mode for telemetry.');
    }
    if (workspaceSettings.telemetry.otlpEndpoint !== oTelEndpoint) {
      workspaceSettings.telemetry.otlpEndpoint = oTelEndpoint;
      settingsModified = true;
      console.log(`🔧 Set telemetry OTLP endpoint to ${oTelEndpoint}.`);
    }
    if (workspaceSettings.telemetry.target !== target) {
      workspaceSettings.telemetry.target = target;
      settingsModified = true;
      console.log(`🎯 Set telemetry target to ${target}.`);
    }
  } else {
    if (workspaceSettings.telemetry.enabled === true) {
      delete workspaceSettings.telemetry.enabled;
      settingsModified = true;
      console.log('⚙️  Disabled telemetry in workspace settings.');
    }
    if (workspaceSettings.telemetry.otlpEndpoint) {
      delete workspaceSettings.telemetry.otlpEndpoint;
      settingsModified = true;
      console.log('🔧 Cleared telemetry OTLP endpoint.');
    }
    if (workspaceSettings.telemetry.target) {
      delete workspaceSettings.telemetry.target;
      settingsModified = true;
      console.log('🎯 Cleared telemetry target.');
    }
    if (Object.keys(workspaceSettings.telemetry).length === 0) {
      delete workspaceSettings.telemetry;
    }

    if (
      originalSandboxSettingToRestore !== undefined &&
      workspaceSettings.sandbox !== originalSandboxSettingToRestore
    ) {
      workspaceSettings.sandbox = originalSandboxSettingToRestore;
      settingsModified = true;
      console.log('✅ Restored original sandbox setting.');
    }
  }

  if (settingsModified) {
    writeJsonFile(WORKSPACE_SETTINGS_FILE, workspaceSettings);
    console.log('✅ Workspace settings updated.');
  } else {
    console.log(
      enable
        ? '✅ Workspace settings are already configured for telemetry.'
        : '✅ Workspace settings already reflect telemetry disabled.',
    );
  }
  return currentSandboxSetting;
}

// 【補足】プロセス終了時の後始末を登録する。exit イベントで、テレメトリ設定を元に戻し、
// 起動した子プロセスに SIGTERM を送り、ログファイルの FD を閉じる。cleanedUp フラグで二重実行を防ぐ。
// SIGINT（Ctrl+C）/ SIGTERM では process.exit(0) を呼び、それが exit イベント経由で cleanup を走らせる。
// 【注意: 実装との差異】cleanup 内の manageTelemetrySettings(false, null, originalSandboxSetting) は
// 第 3 引数（target）に元の sandbox 設定を渡しており、第 4 引数 originalSandboxSettingToRestore は
// undefined になる。そのため sandbox 設定の復元は実際には行われない。
export function registerCleanup(
  getProcesses,
  getLogFileDescriptors,
  originalSandboxSetting,
) {
  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;

    console.log('\n👋 Shutting down...');

    manageTelemetrySettings(false, null, originalSandboxSetting);

    const processes = getProcesses ? getProcesses() : [];
    processes.forEach((proc) => {
      if (proc && proc.pid) {
        const name = path.basename(proc.spawnfile);
        try {
          console.log(`🛑 Stopping ${name} (PID: ${proc.pid})...`);
          process.kill(proc.pid, 'SIGTERM');
          console.log(`✅ ${name} stopped.`);
        } catch (e) {
          if (e.code !== 'ESRCH') {
            console.error(`Error stopping ${name}: ${e.message}`);
          }
        }
      }
    });

    const logFileDescriptors = getLogFileDescriptors
      ? getLogFileDescriptors()
      : [];
    logFileDescriptors.forEach((fd) => {
      if (fd) {
        try {
          fs.closeSync(fd);
        } catch (_) {
          /* no-op */
        }
      }
    });
  };

  process.on('exit', cleanup);
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
  process.on('uncaughtException', (err) => {
    console.error('Uncaught Exception:', err);
    cleanup();
    process.exit(1);
  });
}
