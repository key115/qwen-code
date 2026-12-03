// 【補足】このファイルの役割: デスクトップ同梱ランタイム（prepare-runtime.js が作る runtime/qwen-code）を
// 検証する共通チェック関数群。呼び出し元:
//   - scripts/smoke-runtime.js: ビルド直後のランタイムディレクトリを検証（verifyRuntimeIntegrity / verifyBundledRipgrep）
//   - scripts/smoke-linux-installers.js: .deb/.rpm/AppImage をインストール・展開した後のランタイムを検証（3 関数すべて）
// どの関数も問題があれば Error を投げ、呼び出し側のスモークテストを失敗させる。
// 単体の動作は scripts/test-release.js でも検証されている。
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// 【補足】ターゲット（manifest.json の target）→ lib/vendor/ripgrep/ 配下の [ディレクトリ名, 実行ファイル名]。
// ripgrep（rg）は CLI の検索ツールが使う外部バイナリで、ターゲットごとに 1 つだけ同梱される。
const ripgrepByTarget = new Map([
  ['darwin-arm64', ['arm64-darwin', 'rg']],
  ['darwin-x64', ['x64-darwin', 'rg']],
  ['linux-arm64', ['arm64-linux', 'rg']],
  ['linux-x64', ['x64-linux', 'rg']],
  ['win32-x64', ['x64-win32', 'rg.exe']],
]);

// 【補足】ランタイムの完全性検証。手順:
//   1. 必須ファイル（manifest/checksums/ライセンス/CLI エントリー/Web Shell/generated-ui 資産）が実在するか
//   2. manifest.json に必須フィールド（バージョン・コミット・ターゲット・Node 版・ビルド日時）が揃っているか
//   3. 必須ファイル（checksums.json 自身を除く）が checksums.json に載っているか
//   4. checksums.json に載った全ファイルが実在し、SHA-256 が一致するか（不一致は全件まとめて報告）
// 戻り値は manifest オブジェクト（呼び出し側は manifest.target を ripgrep 検証などに使う）。
// 【補足】macOS ではコード署名でバイナリが変わるため、リリースワークフローは署名後に
// prepare-runtime.js --refresh-checksums でハッシュを更新してからこの検証を通す。
export function verifyRuntimeIntegrity(runtimeRoot) {
  const required = [
    'manifest.json',
    'checksums.json',
    'LICENSE',
    'NOTICE',
    'node/LICENSE',
    'lib/cli-entry.js',
    'lib/web-shell/index.html',
    'lib/generated-ui/main.js',
    'lib/generated-ui/app.html',
    'lib/generated-ui/skills/generated-ui/SKILL.md',
    'lib/generated-ui/THIRD_PARTY_NOTICES.txt',
  ];
  for (const relative of required) {
    const file = path.join(runtimeRoot, relative);
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Bundled runtime file is missing: ${relative}`);
    }
  }
  const manifest = JSON.parse(
    fs.readFileSync(path.join(runtimeRoot, 'manifest.json'), 'utf8'),
  );
  for (const field of [
    'desktopVersion',
    'qwenCodeVersion',
    'qwenCodeCommit',
    'target',
    'node',
    'builtAt',
  ]) {
    if (!manifest[field])
      throw new Error(`Runtime manifest is missing ${field}`);
  }
  const checksums = JSON.parse(
    fs.readFileSync(path.join(runtimeRoot, 'checksums.json'), 'utf8'),
  );
  const mismatched = [];
  for (const relative of required) {
    if (relative !== 'checksums.json' && !checksums[relative]) {
      throw new Error(`Bundled runtime checksum is missing: ${relative}`);
    }
  }
  for (const [relative, expected] of Object.entries(checksums)) {
    const file = path.join(runtimeRoot, relative);
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Checksummed runtime file is missing: ${relative}`);
    }
    const actual = crypto
      .createHash('sha256')
      .update(fs.readFileSync(file))
      .digest('hex');
    if (actual !== expected) mismatched.push(relative);
  }
  if (mismatched.length > 0) {
    throw new Error(
      `Bundled runtime checksum mismatch: ${mismatched.join(', ')}`,
    );
  }
  return manifest;
}

// 【補足】同梱 Node.js が実際に起動できるかを `node --version` で確認する（15 秒でタイムアウト）。
// パスは実行中の OS で決める（Windows は node/node.exe、それ以外は node/bin/node）。
// 実行権限の欠落やライブラリ不足（Linux パッケージの展開不備など）をここで検出する。
export function verifyBundledNode(runtimeRoot) {
  const nodePath =
    process.platform === 'win32'
      ? path.join(runtimeRoot, 'node', 'node.exe')
      : path.join(runtimeRoot, 'node', 'bin', 'node');
  const result = spawnSync(nodePath, ['--version'], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `Bundled runtime node is not runnable: ${result.error?.code ?? result.status}`,
    );
  }
  console.log(`Bundled runtime node ready (${result.stdout.trim()})`);
}

// 【補足】ターゲット用の ripgrep が存在し、`rg --version` が成功して出力が "ripgrep" で始まるかを確認する。
// 失敗時は spawn エラー・標準出力・標準エラーをまとめてメッセージに含める（CI ログで原因を追えるように）。
export function verifyBundledRipgrep(runtimeRoot, target) {
  const targetPath = ripgrepByTarget.get(target);
  if (!targetPath) throw new Error(`Unsupported desktop target: ${target}`);
  const ripgrepPath = path.join(
    runtimeRoot,
    'lib',
    'vendor',
    'ripgrep',
    ...targetPath,
  );
  if (!fs.statSync(ripgrepPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Bundled ripgrep is missing for ${target}`);
  }
  const result = spawnSync(ripgrepPath, ['--version'], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (
    result.error ||
    result.status !== 0 ||
    !result.stdout.startsWith('ripgrep')
  ) {
    throw new Error(
      `Bundled ripgrep failed its version probe for ${target}:\n${result.error?.message ?? ''}${result.stdout}${result.stderr}`,
    );
  }
  console.log(`Bundled ripgrep ready (${result.stdout.split('\n', 1)[0]})`);
}
