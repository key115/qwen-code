/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpathSync } from 'node:fs';
import { access, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yauzl from 'yauzl';

// 【補足】このファイルの役割: リリース成果物（拡張の dist/extension、配布用 zip、ルートの CLI バンドル dist/）に
// chrome-devtools-mcp や puppeteer-core のコードが紛れ込んでいないかを検査するスクリプト。
// - package.json の `scan:artifacts` / `test:release` から実行される。テストは artifact-scan.test.js
// - 見つかれば禁止シグネチャ（signature）を列挙して終了コード 1、無ければ "ARTIFACT-SCAN: PASS" を出力
// - これらのライブラリは拡張・CLI に同梱せず、別プロセス（QWEN_CDP_MCP_COMMAND で指定）として動かす
//   設計なので、混入は依存関係の誤りを意味する【推測】
// - シンボリックリンクも成果物に含めてはならないとして拒否する

// Source-level signatures catch unbundled adapter code in the root dist/
// bundle (which is not minified). The esbuild-metafile provenance scan catches
// bundled adapters in dist/extension (which IS minified, so string signatures
// would not survive). Both scans are needed.
//
// 日本語
// ソースレベルのシグネチャ（文字列）は、ルートの dist/ バンドル（minify されていない）に含まれる
// 未バンドルのアダプタコードを検出する。esbuild メタファイルによる由来（provenance）スキャンは、
// dist/extension（こちらは minify されるので文字列シグネチャが残らない）にバンドルされたアダプタを検出する。
// 両方のスキャンが必要。
const DEFAULT_SIGNATURES = [
  'class McpContext',
  'class PageCollector',
  'chrome-devtools-mcp/build/src',
  'node_modules/chrome-devtools-mcp',
  'puppeteer-core/lib/cjs/puppeteer',
];
// 【補足】成果物に必ず存在すべきファイル（esbuild.background.config.js が出力し、sidepanel.html が読み込む）。
const REQUIRED_ARTIFACT_FILES = ['sidepanel/capability-status.js'];

// 【補足】メタファイルの inputs（バンドルに取り込まれた入力ファイルのパス）にこれらが含まれていたら違反。
const DEFAULT_PROVENANCE_SIGNATURES = [
  'node_modules/chrome-devtools-mcp/',
  'node_modules/puppeteer-core/',
];

// 【補足】root 以下の通常ファイルを再帰的に列挙する。シンボリックリンクを見つけたら例外を投げる。
async function listFiles(root) {
  const files = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const absolutePath = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(absolutePath)));
    else if (entry.isFile()) files.push(absolutePath);
    else if (entry.isSymbolicLink()) {
      throw new Error(
        `Symbolic links are not allowed in release artifacts: ${absolutePath}`,
      );
    }
  }
  return files;
}

// 【補足】esbuild のメタファイル（JSON）を読み、inputs のキー（入力パス）に禁止シグネチャを含むものを返す。
// Windows の '\\' 区切りを '/' に正規化してから比較する。戻り値は { file, signature } の配列。
export async function scanEsbuildMetafile(
  metafilePath,
  signatures = DEFAULT_PROVENANCE_SIGNATURES,
) {
  const metafile = JSON.parse(await readFile(metafilePath, 'utf8'));
  const findings = [];
  for (const input of Object.keys(metafile.inputs ?? {})) {
    const normalized = input.replaceAll('\\', '/');
    for (const signature of signatures) {
      if (normalized.includes(signature)) {
        findings.push({ file: `${metafilePath}:${normalized}`, signature });
      }
    }
  }
  return findings;
}

// 【補足】yauzl のコールバック API を Promise に包む。lazyEntries: true にすると readEntry() を呼ぶまで
// 次のエントリーを読まないので、1 件ずつ順に処理できる。
const openZip = (zipPath) =>
  new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (error, zip) => {
      if (error) reject(error);
      else resolve(zip);
    });
  });

// 【補足】zip 内の全ファイルを { name, content(Buffer) } の配列として読み出す。処理の流れ:
//   1. zip.readEntry() で次のエントリーを要求 → 'entry' イベントが発火
//   2. ディレクトリ（名前が '/' で終わる）は読み飛ばし、ファイルは openReadStream で中身を集める
//   3. ストリームの 'end' でエントリーを追加し、また readEntry() → 全件終わると 'end' イベントで resolve
// externalFileAttributes の上位 16 ビットは Unix のファイルモードで、0o120000 はシンボリックリンクを表す。
// settled フラグで resolve/reject が二重に呼ばれないようにし、どちらの場合も zip を閉じる。
export async function readZipEntries(zipPath) {
  await access(zipPath).catch(() => {
    throw new Error(`Artifact archive does not exist: ${zipPath}`);
  });
  const zip = await openZip(zipPath);
  return new Promise((resolve, reject) => {
    const entries = [];
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      zip.close();
      reject(error);
    };
    zip.once('error', fail);
    zip.once('end', () => {
      if (settled) return;
      settled = true;
      zip.close();
      resolve(entries);
    });
    zip.on('entry', (entry) => {
      const unixType = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (unixType === 0o120000) {
        fail(
          new Error(
            `Symbolic links are not allowed in release artifacts: ${entry.fileName}`,
          ),
        );
        return;
      }
      if (entry.fileName.endsWith('/')) {
        zip.readEntry();
        return;
      }
      zip.openReadStream(entry, (error, stream) => {
        if (error) {
          fail(error);
          return;
        }
        const chunks = [];
        stream.on('data', (chunk) => chunks.push(chunk));
        stream.once('error', fail);
        stream.once('end', () => {
          entries.push({
            name: entry.fileName,
            content: Buffer.concat(chunks),
          });
          zip.readEntry();
        });
      });
    });
    zip.readEntry();
  });
}

// 【補足】配布用 zip の各エントリーを UTF-8 文字列として禁止シグネチャを検索する。
export async function scanZipArtifact(
  zipPath,
  signatures = DEFAULT_SIGNATURES,
) {
  const findings = [];
  for (const entry of await readZipEntries(zipPath)) {
    const content = entry.content.toString('utf8');
    for (const signature of signatures) {
      if (content.includes(signature)) {
        findings.push({ file: `${zipPath}:${entry.name}`, signature });
      }
    }
  }
  return findings;
}

// 【補足】文字列検索の対象外とするバイナリ系拡張子（.map はソースマップで、元ソースのパスを含み誤検知するため除外【推測】）。
const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.wasm',
  '.node',
  '.map',
]);

// 【補足】指定ディレクトリ群のテキストファイルを全走査し、禁止シグネチャを含むファイルを返す。
export async function scanArtifactRoots(
  roots,
  signatures = DEFAULT_SIGNATURES,
) {
  const findings = [];
  for (const root of roots) {
    for (const file of await listFiles(root)) {
      if (BINARY_EXTENSIONS.has(path.extname(file).toLowerCase())) continue;
      const content = await readFile(file, 'utf8');
      for (const signature of signatures) {
        if (content.includes(signature)) findings.push({ file, signature });
      }
    }
  }
  return findings;
}

// Node realpaths the ESM main entry but not process.argv[1], so comparing the
// raw paths silently skips main() under a symlinked checkout (macOS /tmp ->
// /private/tmp, symlinked worktrees). Compare realpaths on both sides.
//
// 日本語
// Node は ESM のメインエントリーを realpath 化するが process.argv[1] はしないため、生のパス同士を比べると
// シンボリックリンク経由のチェックアウト（macOS の /tmp -> /private/tmp、リンクされた worktree）で
// main() が黙ってスキップされる。両側とも realpath で比較する。
// 【補足】Java の `public static void main` に相当する判定。テストから import されたときは main() を走らせない。
const isMainEntry = () =>
  Boolean(process.argv[1]) &&
  fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);

// 【補足】CLI エントリー。引数なしなら既定モード（拡張の出力先 + 必須ファイル + メタファイル + zip +
// 任意でルートの CLI バンドル）を検査する。引数でディレクトリを渡すとそのディレクトリだけを検査する（positional モード）。
async function main() {
  const packageRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
  );
  const repoRoot = path.resolve(packageRoot, '../..');
  const outDir = process.env.EXTENSION_OUT_DIR || 'dist/extension';
  // A store build stages its own directory and archive, so both move together.
  // ストア向けビルドは独自のディレクトリとアーカイブを用意するので、両方が一緒に切り替わる。
  const archive = process.env.EXTENSION_ZIP || 'chrome-extension.zip';
  const roots = process.argv.slice(2);
  let positionalMode = false;
  let optionalRoots;
  let requiredMetafilePaths;
  let optionalMetafilePaths;
  let zipPath;
  if (roots.length === 0) {
    roots.push(path.resolve(packageRoot, outDir));
    // The root CLI bundle and its metafile only exist after `npm run bundle`
    // (and `cross-env DEV=true npm run bundle` for the metafile), so a
    // package-level run skips them with a warning instead of failing.
    //
    // 日本語
    // ルートの CLI バンドルとそのメタファイルは `npm run bundle` の後にしか存在しない
    // （メタファイルは `cross-env DEV=true npm run bundle` の場合のみ）。そのため、パッケージ単体での実行では
    // 失敗にせず警告を出してスキップする。
    optionalRoots = [path.join(repoRoot, 'dist')];
    // Mirrors esbuild.background.config.js: the metafile lands next to the
    // output directory root, including EXTENSION_OUT_DIR overrides.
    // esbuild.background.config.js と対応させる: メタファイルは出力ディレクトリのルートの隣に置かれる
    // （EXTENSION_OUT_DIR の上書き時も同様）。
    requiredMetafilePaths = [
      path.join(
        path.dirname(path.resolve(packageRoot, outDir)),
        'esbuild.json',
      ),
    ];
    optionalMetafilePaths = [path.join(repoRoot, 'dist/esbuild.json')];
    zipPath = path.resolve(packageRoot, archive);
  } else {
    console.warn(
      'artifact-scan: positional roots provided; skipping required-file, esbuild metafile, and zip scans',
    );
    positionalMode = true;
  }
  // 【補足】ここから検査本体: 1) 対象ディレクトリの存在確認 → 2) 必須ファイルの確認 → 3) 任意ルートの追加
  // → 4) ディレクトリ走査 → 5) 必須/任意メタファイルの由来スキャン → 6) zip スキャン → 7) 結果出力。
  // 失敗時は process.exit ではなく process.exitCode を設定し、出力を流し切ってから終了させる。
  for (const root of roots) {
    await access(root).catch(() => {
      throw new Error(`Artifact directory does not exist: ${root}`);
    });
  }
  if (!positionalMode) {
    for (const root of roots) {
      for (const required of REQUIRED_ARTIFACT_FILES) {
        await access(path.join(root, required)).catch(() => {
          throw new Error(
            `Required artifact file missing: ${path.join(root, required)}`,
          );
        });
      }
    }
  }
  for (const root of optionalRoots ?? []) {
    const present = await access(root).then(
      () => true,
      () => false,
    );
    if (!present) {
      console.warn(
        `artifact-scan: skipping ${root} (run "npm run bundle" at the repo root to scan the CLI bundle)`,
      );
      continue;
    }
    roots.push(root);
  }
  const findings = await scanArtifactRoots(roots);
  const scannedMetafiles = [];
  for (const metafilePath of requiredMetafilePaths ?? []) {
    await access(metafilePath).catch(() => {
      throw new Error(
        `Esbuild metafile does not exist: ${metafilePath}. Run "npm run package" in packages/chrome-extension first.`,
      );
    });
    findings.push(...(await scanEsbuildMetafile(metafilePath)));
    scannedMetafiles.push(metafilePath);
  }
  for (const metafilePath of optionalMetafilePaths ?? []) {
    const present = await access(metafilePath).then(
      () => true,
      () => false,
    );
    if (!present) {
      console.warn(
        `artifact-scan: skipping ${metafilePath} (run "cross-env DEV=true npm run bundle" at the repo root to scan the CLI bundle)`,
      );
      continue;
    }
    findings.push(...(await scanEsbuildMetafile(metafilePath)));
    scannedMetafiles.push(metafilePath);
  }
  if (zipPath) findings.push(...(await scanZipArtifact(zipPath)));
  if (findings.length > 0) {
    for (const finding of findings) {
      console.error(
        `${finding.file}: forbidden signature ${finding.signature}`,
      );
    }
    process.exitCode = 1;
    return;
  }
  console.log(
    `ARTIFACT-SCAN: PASS (${[...roots, ...scannedMetafiles, ...(zipPath ? [zipPath] : [])].join(', ')})`,
  );
}

if (isMainEntry()) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
