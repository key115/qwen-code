/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: インストール済み拡張機能（extension）のディレクトリから Mod の
// エントリモジュールとマニフェスト情報を安全に読み込む。
// - readModFile: 拡張機能ディレクトリ内のファイルを、symlink を拒否しつつサイズ上限付きで読む
//   （呼び出し元: 本ファイル、packages/core/src/mods/module-loader.ts）
// - loadModSource: qwen-extension.json / .claude-plugin/plugin.json / hooks.json を読み、
//   Mod 定義（ModDefinition）を返す。Mod でなければ undefined
// - loadModDependencies: マニフェストの dependencies だけを読む
// 呼び出し元: packages/cli/src/services/mod-session.ts。
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { openNoFollow } from '../utils/no-follow-open.js';
import { MOD_MAX_BYTES, type ModDefinition } from './types.js';
import { parseModDependencies } from './dependencies.js';

// 【補足】file が root の「配下」にあるかを判定する（root 自身は含まない: relative が空文字なら false）。
function isContainedFile(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return (
    Boolean(relative) &&
    !path.isAbsolute(relative) &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`)
  );
}

// 【補足】拡張機能内のファイルを安全に読み込む。手順:
// 1. 字面上のパスが root 配下か確認する。
// 2. root からファイルまでの各パス要素を lstat し、途中に symlink があれば拒否する。
//    対象がディレクトリなら code: 'EISDIR' 付きのエラーにする（呼び出し元が判別できるよう）。
// 3. realpath 後も root 配下か再確認する。
// 4. openNoFollow（symlink を辿らずに開く）で開き、通常ファイルかつ MOD_MAX_BYTES（256 KiB）以下かを
//    確認してから、上限 + 1 バイトのバッファへ読み込む。stat 後にファイルが伸びた場合も
//    上限超過を検出できるようにするため +1 にしている。
// 戻り値の entry は実パス、source は UTF-8 文字列としての内容。
export async function readModFile(
  root: string,
  file: string,
): Promise<{ entry: string; source: string }> {
  if (!isContainedFile(root, file)) {
    throw new Error('Mod file must stay inside the installed extension.');
  }
  let current = root;
  for (const part of path.relative(root, file).split(path.sep)) {
    current = path.join(current, part);
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink()) {
      throw new Error('Mod files cannot be symbolic links.');
    }
    if (current === file && !stat.isFile()) {
      throw Object.assign(new Error('Mod input must be a regular file.'), {
        code: stat.isDirectory() ? 'EISDIR' : undefined,
      });
    }
  }
  const entry = await fs.realpath(file);
  if (!isContainedFile(root, entry)) {
    throw new Error('Mod file must stay inside the installed extension.');
  }
  const handle = await openNoFollow(entry);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MOD_MAX_BYTES) {
      throw new Error('Mod file exceeds the 256 KiB regular-file limit.');
    }
    const buffer = Buffer.alloc(MOD_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MOD_MAX_BYTES) throw new Error('Mod file is too large.');
    return { entry, source: buffer.subarray(0, bytesRead).toString('utf8') };
  } finally {
    await handle.close();
  }
}

// 【補足】JSON マニフェストを読み込む。先頭の BOM（\uFEFF）を除去してから JSON.parse し、
// オブジェクトでなければエラー。ファイルが存在しない（ENOENT）場合は undefined を返す。
async function readManifest(
  root: string,
  relative: string,
): Promise<Record<string, unknown> | undefined> {
  try {
    if (path.isAbsolute(relative)) {
      throw new Error('Mod manifest path must be relative to the extension.');
    }
    const value: unknown = JSON.parse(
      (await readModFile(root, path.resolve(root, relative))).source.replace(
        /^\uFEFF/,
        '',
      ),
    );
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Mod manifest must be a JSON object.');
    }
    return value as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

// 【補足】拡張機能が Mod かどうかを判定し、Mod 定義を読み込む。手順:
// 1. qwen-extension.json の hooks が拡張機能外を指す文字列なら、従来のフック機構の担当なので undefined。
// 2. hooks ファイルのパスを決める（qwen → claude の plugin.json → 既定 'hooks/hooks.json' の順）。
//    拡張機能外を指す場合は undefined。
// 3. hooks ファイルに 'modules' キーが無ければ通常のフック定義なので undefined（Mod ではない）。
// 4. modules はちょうど 1 つの相対パスで、拡張子が JS/TS/JSX 系でなければエラー。
// 5. マニフェストは claude の上に qwen を重ねて（qwen 優先で）マージし、エントリの内容・userConfig・
//    dependencies を返す。
export async function loadModSource(
  extensionPath: string,
): Promise<ModDefinition | undefined> {
  const root = await fs.realpath(extensionPath);
  const qwen = await readManifest(root, 'qwen-extension.json');
  // External Qwen hook manifests belong to the existing classic hook loader.
  // （日本語: 外部の Qwen フックマニフェストは、既存の従来型フックローダーの担当である。）
  if (
    typeof qwen?.['hooks'] === 'string' &&
    (path.isAbsolute(qwen['hooks']) ||
      !isContainedFile(root, path.resolve(root, qwen['hooks'])))
  ) {
    return undefined;
  }
  // Conversion preserves the effective Claude manifest and its relative paths.
  // （日本語: 変換処理は、有効な Claude マニフェストとその相対パスをそのまま保持する。）
  const claude = await readManifest(root, '.claude-plugin/plugin.json');
  const hooksPath =
    typeof qwen?.['hooks'] === 'string'
      ? qwen['hooks']
      : typeof claude?.['hooks'] === 'string'
        ? claude['hooks']
        : 'hooks/hooks.json';
  // Claude conversion ignores these paths; discovery must not revive them.
  // （日本語: Claude からの変換処理はこれらのパスを無視するので、探索処理でも復活させてはならない。）
  if (
    path.isAbsolute(hooksPath) ||
    !isContainedFile(root, path.resolve(root, hooksPath))
  ) {
    return undefined;
  }
  const hooks = await readManifest(root, hooksPath);
  if (!hooks || !Object.hasOwn(hooks, 'modules')) return undefined;
  const modules = hooks['modules'];
  if (
    !Array.isArray(modules) ||
    modules.length !== 1 ||
    typeof modules[0] !== 'string' ||
    path.isAbsolute(modules[0]) ||
    !/\.(?:[cm]?js|[cm]?ts|[jt]sx)$/.test(modules[0])
  ) {
    throw new Error(
      'Mods require one relative JavaScript, TypeScript or JSX module.',
    );
  }
  const manifest = { ...claude, ...qwen };
  const entry = path.resolve(root, path.dirname(hooksPath), modules[0]);
  return {
    root,
    ...(await readModFile(root, entry)),
    userConfig: manifest['userConfig'],
    dependencies: parseModDependencies(manifest['dependencies']),
  };
}

// 【補足】マニフェストから依存関係だけを読み込む（qwen-extension.json が plugin.json より優先）。
// 呼び出し元: packages/cli/src/services/mod-session.ts（Mod でない通常の依存プラグインにも使う）。
export async function loadModDependencies(extensionPath: string) {
  const root = await fs.realpath(extensionPath);
  const qwen = await readManifest(root, 'qwen-extension.json');
  const claude = await readManifest(root, '.claude-plugin/plugin.json');
  return parseModDependencies({ ...claude, ...qwen }['dependencies']);
}
