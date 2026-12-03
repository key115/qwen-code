#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `npm run package:hosted-installation` から実行され、
// CDN/OSS に置く「ホスト型インストーラー」（curl | bash などで直接実行される
// install/uninstall スクリプト .sh / .bat / .ps1）を dist/installation/ に集めて配置する。
// 主な処理:
// 1. scripts/installation/ から各スクリプトをコピー（.bat は改行を CRLF に変換、.sh は実行権限 0755 を付与）
// 2. コピー前に、必須の機能（引数解析や PATH 掃除など）が含まれているかを正規表現で検査
// 3. --version 指定時は既定バージョン 'latest' をリリースバージョンに書き換え（stamp）
// 4. SHA256SUMS を生成し、書き出した内容と一致するか再検証
// 共通処理（引数解析・SHA-256 計算など）は ./release-script-utils.js。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  fail,
  isMainModule,
  parseArgs,
  parseSha256Sums,
  sha256File,
} from './release-script-utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
// 【補足】ESM には CommonJS の __filename / __dirname が無いので import.meta.url から自作している。

// 【補足】配置するアセットの一覧。sourcePath = リポジトリ内の元ファイル、output = 出力ファイル名、
// mode = 付与するファイル権限、lineEndings: 'crlf' = Windows 向けに改行を CRLF へ変換する指定。

const HOSTED_INSTALLATION_ASSETS = [
  {
    sourcePath: ['scripts', 'installation', 'install-qwen-standalone.sh'],
    output: 'install-qwen-standalone.sh',
    mode: 0o755,
  },
  {
    sourcePath: ['scripts', 'installation', 'install-qwen-standalone.bat'],
    output: 'install-qwen-standalone.bat',
    lineEndings: 'crlf',
  },
  {
    sourcePath: ['scripts', 'installation', 'install-qwen-standalone.ps1'],
    output: 'install-qwen-standalone.ps1',
  },
  {
    sourcePath: ['scripts', 'installation', 'uninstall-qwen-standalone.sh'],
    output: 'uninstall-qwen-standalone.sh',
    mode: 0o755,
  },
  {
    sourcePath: ['scripts', 'installation', 'uninstall-qwen-standalone.ps1'],
    output: 'uninstall-qwen-standalone.ps1',
  },
];
const HOSTED_INSTALLATION_ASSET_NAMES = HOSTED_INSTALLATION_ASSETS.map(
  ({ output }) => output,
);
/** Regex guards that verify each installer script contains required behaviors.
 *  Build fails if a pattern is missing, preventing broken entrypoints from shipping. */
// 各インストーラースクリプトに必須の動作が含まれているかを確かめる正規表現のガード。
// パターンが 1 つでも見つからなければビルドを失敗させ、壊れたエントリーポイントが出荷されるのを防ぐ。
// 【補足】キー = 出力ファイル名、値 = { name: 失敗時に表示する機能名, pattern: 検査用正規表現 } の配列。
const HOSTED_INSTALLER_BEHAVIOR_PATTERNS = {
  'install-qwen-standalone.sh': [
    {
      name: 'QWEN_INSTALL_VERSION',
      pattern: /QWEN_INSTALL_VERSION/,
    },
    {
      name: '--version parser',
      pattern: /--version\)|--version=\*\)/,
    },
  ],
  'install-qwen-standalone.bat': [
    {
      name: 'QWEN_INSTALL_VERSION',
      pattern: /QWEN_INSTALL_VERSION/,
    },
    {
      name: '--version parser',
      pattern: /ARG_KEY!"=="--version"|"%~1"=="--version"/,
    },
    {
      name: '--repair-path parser',
      pattern: /if \/i "%~1"=="--repair-path"/,
    },
    {
      name: '--path-scope parser',
      pattern: /if \/i "!ARG_KEY!"=="--path-scope"/,
    },
    {
      name: 'QWEN_INSTALL_REPAIR_PATH',
      pattern: /QWEN_INSTALL_REPAIR_PATH/,
    },
    {
      name: 'QWEN_INSTALL_PATH_SCOPE',
      pattern: /QWEN_INSTALL_PATH_SCOPE/,
    },
  ],
  'install-qwen-standalone.ps1': [
    {
      name: 'argument forwarding',
      pattern: /& \$qwenInstallerPath @args/,
    },
    {
      name: 'SHA256SUMS verification',
      pattern: /SHA256SUMS/,
    },
    {
      name: 'bat checksum verification',
      pattern: /Get-FileHash/,
    },
    {
      name: 'QWEN_INSTALL_VERSION documentation',
      pattern: /QWEN_INSTALL_VERSION/,
    },
  ],
  'uninstall-qwen-standalone.sh': [
    {
      name: 'standalone directory guard',
      pattern: /is_qwen_standalone_install_dir/,
    },
    {
      name: 'PATH cleanup',
      pattern: /remove_shell_path_entry/,
    },
    {
      name: 'config preservation',
      pattern: /QWEN_UNINSTALL_PURGE/,
    },
  ],
  'uninstall-qwen-standalone.ps1': [
    {
      name: 'standalone directory guard',
      pattern: /Test-QwenStandaloneInstallDir/,
    },
    {
      name: 'PATH cleanup',
      pattern: /Remove-PathEntryFromAllScopes/,
    },
    {
      name: 'current cmd shim cleanup',
      pattern: /Remove-CurrentCmdPathShim/,
    },
    {
      name: 'config preservation',
      pattern: /QWEN_UNINSTALL_PURGE/,
    },
  ],
};
// Narrow regexes that pin the default-version assignment to `latest`.
// Substring matching alone would let the word "latest" leak in via comments
// or help text even when the actual default has been changed. The patterns
// allow whitespace flexibility but require the literal default value.
// 既定バージョンの代入が `latest` であることを固定する、対象を絞った正規表現。
// 単なる部分一致だと、実際の既定値が変更されていてもコメントやヘルプ文の "latest" という単語で
// 通ってしまう。空白の揺れは許容するが、既定値そのものは文字どおり一致を要求する。
// 【補足】ホスト型の入口は常に最新版を入れる前提なので、ソース側が latest でないとビルドを失敗させる
// （--version 指定時の書き換えは、この検査の後にコピー先に対して行う）。
const HOSTED_INSTALLER_DEFAULT_VERSION_PATTERNS = {
  'install-qwen-standalone.sh':
    /VERSION\s*=\s*"\$\{QWEN_INSTALL_VERSION:-latest\}"/,
  'install-qwen-standalone.bat': /set\s+"VERSION=latest"/,
};
// install-qwen-standalone.ps1 is a shim that downloads the .bat and forwards
// `@args` unchanged, so it has no VERSION variable to default-pin. Guard the
// shim instead with forbidden-content patterns: any attempt to hardcode a
// specific version (either by assigning $env:QWEN_INSTALL_VERSION or by
// prepending --version to the forwarded argument list) fails the build.
// Patterns are matched per non-comment line (PowerShell line comments start
// with `#`) so the usage examples in the header docstring keep working.
// install-qwen-standalone.ps1 は .bat をダウンロードして `@args` をそのまま渡すだけの薄いラッパー（shim）なので、
// 既定値を固定すべき VERSION 変数を持たない。代わりに「含まれてはならない内容」のパターンで shim を守る:
// 特定バージョンをハードコードしようとする試み（$env:QWEN_INSTALL_VERSION への代入や、
// 転送する引数リストの先頭への --version 追加）があればビルドを失敗させる。
// パターンはコメント以外の行に対して照合する（PowerShell の行コメントは `#` で始まる）ので、
// ヘッダーの説明に書かれた使用例は引き続き問題にならない。
// 【補足】実装上は全文に `m`（複数行）フラグ付きの `^\s*...` で照合しており、行頭が `#` の行は
// 自然にマッチしない、という形で「コメント以外の行」を実現している。
const HOSTED_INSTALLER_FORBIDDEN_PATTERNS = {
  'install-qwen-standalone.ps1': [
    {
      name: 'no hardcoded QWEN_INSTALL_VERSION assignment',
      pattern: /^\s*\$env:QWEN_INSTALL_VERSION\s*=/m,
    },
    {
      name: 'no hardcoded --version prepended to forwarded args',
      pattern:
        /^\s*&\s+\$qwenInstallerPath\s+(?:'--version'|"--version"|--version)/m,
    },
  ],
};
// SHA256SUMS is allowed in an existing output directory because every staging
// run rewrites it from scratch after copying the hosted installer assets.
// 既存の出力ディレクトリに SHA256SUMS があるのは許容する。毎回のステージングで、
// アセットのコピー後に一から書き直されるため。
// 【補足】この集合に無いファイルが出力先にあると assertNoUnexpectedHostedFiles() が失敗させる
// （古い不要ファイルが一緒にアップロードされるのを防ぐ）。
const HOSTED_INSTALLATION_OUTPUT_NAMES = new Set([
  ...HOSTED_INSTALLATION_ASSET_NAMES,
  'SHA256SUMS',
]);

const ARG_DEFS = {
  '--out-dir': { key: 'outDir', type: 'value' },
  '--version': { key: 'version', type: 'value' },
};

// 【補足】直接実行されたときだけ main() を呼ぶ（テストからは export した関数を import して使う）。
// トップレベル await は ESM（.js だが package.json の "type": "module"）なので使える。
if (isMainModule(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2), ARG_DEFS);
  if (args.help) {
    printUsage();
    return;
  }

  const outDir = path.resolve(
    args.outDir || path.join(rootDir, 'dist', 'installation'),
  );
  await buildHostedInstallationAssets(outDir, { version: args.version });
}

function printUsage() {
  console.log(`Usage: npm run package:hosted-installation -- [options]

Stages hosted installer entrypoint assets for CDN/OSS upload.

Options:
  --out-dir PATH        Output directory. Defaults to dist/installation.
  --version VERSION     Stamp the release version into copied installers so
                        they default to installing that version instead of
                        'latest'. Should match the release tag (e.g. v1.2.3).
  -h, --help            Show this help message.
`);
}

// 【補足】処理全体の本体。options.root はテストで別ディレクトリを元ファイルの場所として使うための差し替え口。
// 各アセットについて: 存在確認 → 内容の検査 → コピー → （指定時）バージョン書き換え → 権限設定。
// 最後に SHA256SUMS を書き、読み戻して全ファイルのハッシュを再検証する。
async function buildHostedInstallationAssets(outDir, options = {}) {
  const root = options.root || rootDir;
  const version = options.version || undefined;
  fs.mkdirSync(outDir, { recursive: true });
  assertNoUnexpectedHostedFiles(outDir);

  for (const asset of HOSTED_INSTALLATION_ASSETS) {
    const source = path.join(root, ...asset.sourcePath);
    if (!fs.existsSync(source)) {
      fail(`Hosted installer source asset not found: ${source}`);
    }
    assertHostedInstallerSource(source, asset.output);

    const destination = path.join(outDir, asset.output);
    copyHostedInstallationAsset(source, destination, asset);
    if (version) {
      stampVersionInAsset(destination, asset.output, version);
    }
    if (asset.mode !== undefined) {
      fs.chmodSync(destination, asset.mode);
    }
  }

  await writeHostedSha256Sums(outDir);
  await assertHostedInstallationAssetChecksums(outDir);
}

function assertNoUnexpectedHostedFiles(outDir) {
  const unexpected = fs
    .readdirSync(outDir)
    .filter((entryName) => !HOSTED_INSTALLATION_OUTPUT_NAMES.has(entryName))
    .sort();

  if (unexpected.length > 0) {
    fail(`Unexpected hosted installer asset: ${unexpected.join(', ')}`);
  }
}

// 【補足】.bat は cmd.exe が LF 改行だと誤動作することがあるため CRLF に統一する。
// `\r?\n` で置換するので、元が CRLF でも LF でも結果は CRLF になる。
function copyHostedInstallationAsset(source, destination, asset) {
  if (asset.lineEndings === 'crlf') {
    const contents = fs.readFileSync(source, 'utf8');
    fs.writeFileSync(destination, contents.replace(/\r?\n/g, '\r\n'));
    return;
  }

  fs.copyFileSync(source, destination);
}

/**
 * Replaces the default 'latest' version in a copied installer asset with the
 * given release version so the hosted installer installs the tagged version.
 *
 * 日本語
 * コピー済みのインストーラーに書かれた既定バージョン 'latest' を、指定のリリースバージョンに置き換える。
 * これにより、ホストされたインストーラーはタグ付けされたそのバージョンをインストールするようになる。
 * 【補足】.sh と .bat だけが対象。.ps1 は .bat に引数を渡すだけなので書き換え不要。
 * 置換元の文字列が見つからなければ（スクリプト側の書式が変わった場合）ビルドを失敗させる。
 *
 * @param {string} filePath - Path to the copied asset on disk.（コピー済みアセットのディスク上のパス）
 * @param {string} assetName - Logical asset name (e.g. 'install-qwen-standalone.sh').（論理的なアセット名）
 * @param {string} version - Release version to stamp (e.g. 'v1.2.3' or '1.2.3').（埋め込むリリースバージョン）
 */
function stampVersionInAsset(filePath, assetName, version) {
  const replacements = {
    'install-qwen-standalone.sh': {
      from: 'VERSION="${QWEN_INSTALL_VERSION:-latest}"',
      to: `VERSION="\${QWEN_INSTALL_VERSION:-${version}}"`,
    },
    'install-qwen-standalone.bat': {
      from: 'set "VERSION=latest"',
      to: `set "VERSION=${version}"`,
    },
  };

  const replacement = replacements[assetName];
  if (!replacement) {
    return;
  }

  let contents = fs.readFileSync(filePath, 'utf8');
  if (!contents.includes(replacement.from)) {
    fail(
      `Cannot stamp version in ${assetName}: expected default version pattern not found`,
    );
  }
  contents = contents.replace(replacement.from, replacement.to);
  fs.writeFileSync(filePath, contents);
}

// 【補足】元スクリプトの内容を 3 種類のルールで検査する:
// 1. 必須パターン（HOSTED_INSTALLER_BEHAVIOR_PATTERNS）がすべて含まれる
// 2. 既定バージョンが latest（HOSTED_INSTALLER_DEFAULT_VERSION_PATTERNS）
// 3. 禁止パターン（HOSTED_INSTALLER_FORBIDDEN_PATTERNS）が含まれない
function assertHostedInstallerSource(source, output) {
  const contents = fs.readFileSync(source, 'utf8');
  const missing = (HOSTED_INSTALLER_BEHAVIOR_PATTERNS[output] || [])
    .filter(({ pattern }) => !pattern.test(contents))
    .map(({ name }) => name);
  if (missing.length > 0) {
    fail(
      `${output} is missing hosted installer behavior: ${missing.join(', ')}`,
    );
  }

  const defaultPattern = HOSTED_INSTALLER_DEFAULT_VERSION_PATTERNS[output];
  if (defaultPattern && !defaultPattern.test(contents)) {
    fail(
      `${output} default install version must be 'latest' for the hosted entrypoint`,
    );
  }

  const forbidden = (HOSTED_INSTALLER_FORBIDDEN_PATTERNS[output] || []).filter(
    ({ pattern }) => pattern.test(contents),
  );
  if (forbidden.length > 0) {
    fail(
      `${output} must not contain: ${forbidden.map(({ name }) => name).join(', ')}`,
    );
  }
}

// 【補足】`sha256sum` コマンドと同じ形式（"<ハッシュ><空白 2 つ><ファイル名>"）でファイル名順に書き出す。
// 利用者は `sha256sum -c SHA256SUMS` 等でダウンロードしたスクリプトの改ざんを検証できる。
async function writeHostedSha256Sums(outDir) {
  const lines = [];
  const assets = [...HOSTED_INSTALLATION_ASSETS].sort((left, right) =>
    left.output.localeCompare(right.output),
  );
  for (const { output } of assets) {
    const hash = await sha256File(path.join(outDir, output));
    lines.push(`${hash}  ${output}`);
  }
  fs.writeFileSync(path.join(outDir, 'SHA256SUMS'), `${lines.join('\n')}\n`);
}

// 【補足】書き出した SHA256SUMS を読み戻し、各ファイルの実際のハッシュと一致するかを確認する（自己検証）。
async function assertHostedInstallationAssetChecksums(outDir) {
  const checksumsPath = path.join(outDir, 'SHA256SUMS');
  const checksums = parseSha256Sums(fs.readFileSync(checksumsPath, 'utf8'));

  for (const { output } of HOSTED_INSTALLATION_ASSETS) {
    const expected = checksums.get(output);
    if (!expected) {
      fail(`Missing checksum entry for ${output}`);
    }

    const actual = await sha256File(path.join(outDir, output));
    if (actual !== expected) {
      fail(
        `Checksum mismatch for ${output}: expected ${expected}, got ${actual}`,
      );
    }
  }
}

export {
  HOSTED_INSTALLATION_ASSETS,
  HOSTED_INSTALLATION_ASSET_NAMES,
  assertHostedInstallationAssetChecksums,
  buildHostedInstallationAssets,
};
