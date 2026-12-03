/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 開発用起動スクリプト scripts/start.js が CLI を起動する前に毎回実行し、
// packages/cli のソースが前回ビルド（dist/.last_build の更新時刻）より新しくなっていないかを調べる。
// 古ければ警告を、環境変数 QWEN_CODE_WARNINGS_FILE で指定された一時ファイルに書き出す。
// CLI は起動時にこのファイルを読んで警告を画面に表示する。
// 起動を妨げないよう、どんな場合も終了コード 0 で終わる（予期しない stat エラーのときだけ 1）。
import fs from 'node:fs';
import path from 'node:path';

// --- Configuration ---
// --- 設定（ここから） ---
const cliPackageDir = path.resolve('packages', 'cli'); // Base directory for the CLI package （CLI パッケージのベースディレクトリ）
const buildTimestampPath = path.join(cliPackageDir, 'dist', '.last_build'); // Path to the timestamp file within the CLI package （CLI パッケージ内のビルド時刻ファイルのパス。scripts/build_package.js が作る）
const sourceDirs = [path.join(cliPackageDir, 'src')]; // Source directory within the CLI package （CLI パッケージ内のソースディレクトリ）
const filesToWatch = [
  path.join(cliPackageDir, 'package.json'),
  path.join(cliPackageDir, 'tsconfig.json'),
]; // Specific files within the CLI package （CLI パッケージ内で個別に監視するファイル）
const buildDir = path.join(cliPackageDir, 'dist'); // Build output directory within the CLI package （CLI パッケージ内のビルド出力ディレクトリ）
const warningsFilePath = process.env['QWEN_CODE_WARNINGS_FILE'];
// 【補足】警告ファイルのパスは start.js が環境変数で渡す。未設定なら警告ファイルの読み書きはすべて何もしない。
// 権限 0o600（所有者のみ読み書き可）で書く。
// ---------------------

function clearWarningsFile() {
  if (!warningsFilePath) return;
  try {
    if (fs.existsSync(warningsFilePath)) {
      fs.unlinkSync(warningsFilePath);
    }
  } catch (err) {
    console.warn(
      `[Check Script] Warning: Could not delete previous warnings file: ${err.message}`,
    );
  }
}

function writeWarningsFile(content) {
  if (!warningsFilePath) return;
  try {
    fs.writeFileSync(warningsFilePath, content, { mode: 0o600 });
  } catch (err) {
    console.error(`[Check Script] Error writing warnings file: ${err.message}`);
  }
}

function getMtime(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs; // Use mtimeMs for higher precision （精度の高い mtimeMs を使う）
  } catch (err) {
    if (err.code === 'ENOENT') {
      return null; // File doesn't exist （ファイルが存在しない）
    }
    console.error(`Error getting stats for ${filePath}:`, err);
    process.exit(1); // Exit on unexpected errors getting stats （stat 取得の予期しないエラーでは終了する）
  }
}

// 【補足】ディレクトリを再帰的にたどり、すべてのファイルパスを allFiles に集める。
function findSourceFiles(dir, allFiles = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    // Simple check to avoid recursing into node_modules or build dir itself
    // node_modules やビルド出力ディレクトリ自体に再帰しないための簡易チェック
    if (
      entry.isDirectory() &&
      entry.name !== 'node_modules' &&
      fullPath !== buildDir
    ) {
      findSourceFiles(fullPath, allFiles);
    } else if (entry.isFile()) {
      allFiles.push(fullPath);
    }
  }
  return allFiles;
}

// stderr, not stdout: scripts/start.js runs this with `stdio: 'inherit'` in
// front of EVERY spawn, and start.js is a QWEN_CODE_CLI entry — its stdout is
// consumed by callers (`… review parse-args --stdin | tee plan.json` writes a
// file whose first line must be JSON, not a status message). Status and
// warnings are operator chatter; they belong on stderr with the rest.
//
// 日本語
// stdout ではなく stderr に出す: scripts/start.js は毎回の起動の前に `stdio: 'inherit'` でこれを実行し、
// start.js は QWEN_CODE_CLI のエントリーでもあるため、その stdout は呼び出し側に消費される
// （`… review parse-args --stdin | tee plan.json` は、先頭行が状態メッセージではなく JSON である
// 必要があるファイルを書き出す）。状態表示や警告は運用者向けの雑多な出力なので、他と同様に stderr に出す。
console.error('Checking build status...');

// Clean up old warnings file before check
// チェックの前に古い警告ファイルを削除する
clearWarningsFile();

const buildMtime = getMtime(buildTimestampPath);
if (!buildMtime) {
  // If build is missing, write that as a warning and exit(0) so app can display it
  // ビルドが無い場合はそれを警告として書き出し、アプリ側で表示できるよう exit(0) で終わる
  const errorMessage = `ERROR: Build timestamp file (${path.relative(process.cwd(), buildTimestampPath)}) not found. Run \`npm run build\` first.`;
  console.error(errorMessage); // Still log error here （ここでもエラーはログに出す）
  writeWarningsFile(errorMessage);
  process.exit(0); // Allow app to start and show the error （アプリを起動させ、エラーを表示させる）
}

let newerSourceFileFound = false;
const warningMessages = []; // Collect warnings here （警告をここに集める）
const allSourceFiles = [];

// Collect files from specified directories
// 指定ディレクトリからファイルを集める
sourceDirs.forEach((dir) => {
  const dirPath = path.resolve(dir);
  if (fs.existsSync(dirPath)) {
    findSourceFiles(dirPath, allSourceFiles);
  } else {
    console.warn(`Warning: Source directory "${dir}" not found.`);
  }
});

// Add specific files
// 個別指定のファイルを追加する
filesToWatch.forEach((file) => {
  const filePath = path.resolve(file);
  if (fs.existsSync(filePath)) {
    allSourceFiles.push(filePath);
  } else {
    console.warn(`Warning: Watched file "${file}" not found.`);
  }
});

// Check modification times
// 更新時刻を比較する（ビルド時刻より新しいファイルがあれば警告）
for (const file of allSourceFiles) {
  const sourceMtime = getMtime(file);
  const relativePath = path.relative(process.cwd(), file);
  const isNewer = sourceMtime && sourceMtime > buildMtime;

  if (isNewer) {
    const warning = `Warning: Source file "${relativePath}" has been modified since the last build.`;
    console.warn(warning); // Keep console warning for script debugging （スクリプトのデバッグ用にコンソール警告も残す）
    warningMessages.push(warning);
    newerSourceFileFound = true;
    // break; // Uncomment to stop checking after the first newer file
    // （最初の新しいファイルで打ち切るならコメントを外す）
  }
}

if (newerSourceFileFound) {
  const finalWarning =
    '\nRun "npm run build" to incorporate changes before starting.';
  warningMessages.push(finalWarning);
  console.warn(finalWarning);

  // Write warnings to the temp file
  // 警告を一時ファイルに書き出す
  writeWarningsFile(warningMessages.join('\n'));
} else {
  console.error('Build is up-to-date.');
  // Ensure no stale warning file exists if build is ok
  // ビルドが最新なら、古い警告ファイルが残っていないことを保証する
  clearWarningsFile();
}

process.exit(0); // Always exit successfully so the app starts （アプリが起動できるよう常に正常終了する）
