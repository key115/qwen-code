/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 【補足】このファイルの役割: VS Code 拡張機能に同梱するサードパーティ製パッケージのライセンス表記
// ファイル NOTICES.txt を自動生成する。
// - package.json の "generate:notices"（および "prepare"）スクリプトとして実行され、
//   scripts/prepackage.js のパッケージング手順の中でも呼ばれる。
// - `--bundled <dir>` 付きで実行すると、指定パッケージの bundledDevDependencies だけを起点に生成する
//   【推測】（web-shell など別パッケージの NOTICES 生成用）。
// 処理の流れ:
//   1. main(): package.json の dependencies を起点に collectDependencies() で依存ツリーを再帰的に辿る
//   2. getDependencyLicense(): 各パッケージのライセンス本文・NOTICE・補足ライセンスを集める
//   3. すべてを連結し、改行を LF に統一して NOTICES.txt に書き出す
// OSS ライセンス（MIT の著作権表示保持義務、Apache-2.0 の NOTICE 保持義務など）を守るための仕組み。
// export されている関数は同じディレクトリのテストから個別に検証される。
const projectRoot = path.resolve(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..'),
);
const packagePath = path.join(projectRoot, 'packages', 'vscode-ide-companion');

/**
 * Standard MIT license text used when a package declares MIT but ships no
 * license file (some packages keep the text only in their README). The
 * copyright holder line is taken from package.json metadata when available.
 *
 * 日本語
 * package.json で MIT と宣言しているのにライセンスファイルを同梱していないパッケージ
 * （ライセンス本文を README にしか書いていないものもある）向けの、標準 MIT ライセンス本文。
 * 著作権者の行は、取得できれば package.json のメタデータから補う。
 */
const MIT_FALLBACK_TEXT = `MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

/**
 * Read license information for a dependency from its on-disk location.
 *
 *
 * 日本語
 * インストール先ディレクトリから、依存パッケージのライセンス情報を読み取る。
 * 【補足】集める内容と優先順:
 *   1. ライセンス本文: LICENSE 等のファイル → 既知の欠落パッケージ用の同梱テキスト（saxes）
 *      → MIT 宣言のみの場合の標準本文 → どれも無ければ 'License text not found.' のまま警告
 *   2. 追加セクション: 特例（pako の zlib ヘッダー）、licenses/ ディレクトリ内の補足ライセンス、
 *      pdfjs-dist の wasm 用ライセンス、NOTICE ファイル
 *   package.json 自体が読めない場合は警告のみで、既定値のまま返す（生成全体は止めない）。
 *
 * @param {string} depName - Package name（パッケージ名）
 * @param {string} depVersion - Resolved version string（解決済みのバージョン文字列）
 * @param {string} packageDir - Directory the package is installed in（パッケージのインストール先ディレクトリ）
 * @returns {Promise<{name: string, version: string, repository: string, license: string}>}
 */
async function getDependencyLicense(depName, depVersion, packageDir) {
  let licenseContent = 'License text not found.';
  let repositoryUrl = 'No repository found';

  const depPackageJsonPath = path.join(packageDir, 'package.json');

  try {
    const depPackageJsonContent = await fs.readFile(
      depPackageJsonPath,
      'utf-8',
    );
    const depPackageJson = JSON.parse(depPackageJsonContent);

    repositoryUrl =
      normalizeRepositoryUrl(depPackageJson.repository) || repositoryUrl;

    const packageDir = path.dirname(depPackageJsonPath);
    const licenseFile = await findLicenseFile(
      packageDir,
      depPackageJson.licenseFile,
    );

    if (licenseFile) {
      try {
        licenseContent = await fs.readFile(licenseFile, 'utf-8');
      } catch (e) {
        console.warn(
          `Warning: Failed to read license file for ${depName}: ${e.message}`,
        );
      }
    } else if (depName === 'saxes' && depVersion === '5.0.1') {
      // The published tarball omits https://github.com/lddubeau/saxes/blob/v5.0.1/LICENSE.
      // 公開されている tarball には上記 LICENSE が含まれていないため、リポジトリ内に保存した写しを使う。
      licenseContent = await fs.readFile(
        new URL('./licenses/saxes-5.0.1.txt', import.meta.url),
        'utf-8',
      );
    } else {
      const fallbackLicense = getFallbackLicenseText(
        depPackageJson.license,
        depPackageJson.author,
      );
      if (fallbackLicense) {
        licenseContent = fallbackLicense;
      } else {
        console.warn(`Warning: Could not find license file for ${depName}`);
      }
    }

    // Some packages keep additional license texts outside the top level:
    // a `licenses/` directory (e.g. echarts ships licenses/LICENSE-d3 for
    // its embedded d3-derived files, referenced from its Apache LICENSE)
    // and an Apache-style NOTICE file (required by Apache-2.0 §4(d)).
    // Append both so the notices they accompany are actually shipped.
    //
    // 日本語
    // トップレベル以外に追加のライセンス本文を置いているパッケージがある:
    // `licenses/` ディレクトリ（例: echarts は埋め込んだ d3 由来ファイル用に licenses/LICENSE-d3 を同梱し、
    // Apache LICENSE からそれを参照している）と、Apache 形式の NOTICE ファイル（Apache-2.0 §4(d) で必須）。
    // 両方を追記し、それらが付随する表記が実際に配布物へ含まれるようにする。
    const extraSections = [];
    // pako 1.0.11's top-level LICENSE omits its lib/zlib/inflate.js header.
    // Original: https://registry.npmjs.org/pako/-/pako-1.0.11.tgz
    // pako 1.0.11 のトップレベル LICENSE には lib/zlib/inflate.js のヘッダー（zlib ライセンス）が
    // 含まれていないため、保存済みの写しを追加セクションとして足す。元データは上記 URL。
    if (depName === 'pako' && depVersion === '1.0.11') {
      const zlibLicense = await fs.readFile(
        new URL('./licenses/pako-1.0.11-zlib.txt', import.meta.url),
        'utf-8',
      );
      extraSections.push(
        `--- lib/zlib/inflate.js (Zlib) ---\n\n${zlibLicense.trim()}`,
      );
    }
    const supplementaryFiles = await findSupplementaryLicenseFiles(packageDir);
    if (depName === 'pdfjs-dist') {
      supplementaryFiles.push(
        ...[
          'LICENSE_JBIG2',
          'LICENSE_OPENJPEG',
          'LICENSE_PDFJS_JBIG2',
          'LICENSE_PDFJS_OPENJPEG',
        ].map((file) => path.join(packageDir, 'wasm', file)),
      );
    }
    for (const supplementaryFile of supplementaryFiles) {
      try {
        const content = (await fs.readFile(supplementaryFile, 'utf-8')).replace(
          /[ \t]+$/gm,
          '',
        );
        const relativeName = path
          .relative(packageDir, supplementaryFile)
          .split(path.sep)
          .join('/');
        extraSections.push(`--- ${relativeName} ---\n\n${content.trim()}`);
      } catch (e) {
        console.warn(
          `Warning: Failed to read supplementary license file for ${depName}: ${e.message}`,
        );
      }
    }

    const noticeFile = await findNoticeFile(packageDir);
    if (noticeFile) {
      try {
        const noticeContent = (await fs.readFile(noticeFile, 'utf-8')).trim();
        if (noticeContent) {
          extraSections.push(`--- NOTICE ---\n\n${noticeContent}`);
        }
      } catch (e) {
        console.warn(
          `Warning: Failed to read NOTICE file for ${depName}: ${e.message}`,
        );
      }
    }

    if (extraSections.length > 0) {
      licenseContent = `${licenseContent.replace(/\s+$/, '')}\n\n${extraSections.join('\n\n')}`;
    }
  } catch (e) {
    console.warn(
      `Warning: Could not find package.json for ${depName} at ${depPackageJsonPath}: ${e.message}`,
    );
  }

  return {
    name: depName,
    version: depVersion,
    repository: repositoryUrl,
    license: licenseContent,
  };
}

/**
 * Scan a directory and map lowercased entry names to the actual entry name.
 * The default macOS filesystem is case-insensitive while Linux (CI) is
 * case-sensitive, so a fixed-case candidate list finds a `License` file on
 * macOS but misses it on Linux, making the generated notices
 * platform-dependent. Comparing lowercased names gives the same result on
 * both.
 *
 * 日本語
 * ディレクトリを走査し、「小文字化したエントリ名 → 実際のエントリ名」の対応表を作る。
 * macOS の既定ファイルシステムは大文字小文字を区別しないが、Linux（CI）は区別する。
 * そのため大文字小文字を固定した候補リストで探すと、macOS では `License` が見つかるのに
 * Linux では見つからず、生成される notices がプラットフォームによって変わってしまう。
 * 小文字同士で比較すれば両方で同じ結果になる。
 *
 * @param {string} dir - Directory to scan（走査するディレクトリ）
 * @returns {Promise<Map<string, string>>} Lowercased name -> actual name（小文字名 → 実名の Map）
 */
async function entriesByLowerName(dir) {
  const dirEntries = await fs.readdir(dir).catch(() => []);
  const map = new Map();
  for (const entry of dirEntries) {
    const lower = entry.toLowerCase();
    if (!map.has(lower)) {
      map.set(lower, entry);
    }
  }
  return map;
}

/**
 * Resolve a dependency's license file case-insensitively.
 *
 * 日本語
 * 依存パッケージのライセンスファイルを、大文字小文字を区別せずに探す。
 * 【補足】package.json の licenseFile 指定を最優先し、その後は候補リストの順に試す。
 *
 * @param {string} packageDir - Directory containing the dependency's package.json（package.json があるディレクトリ）
 * @param {string} [licenseFileHint] - License file name declared in package.json, if any（package.json で宣言されたライセンスファイル名。任意）
 * @returns {Promise<string | undefined>} Absolute path to the license file, or undefined（ライセンスファイルの絶対パス。無ければ undefined）
 */
export async function findLicenseFile(packageDir, licenseFileHint) {
  const candidates = [
    licenseFileHint,
    'LICENSE',
    'LICENSE.md',
    'LICENSE.markdown',
    'LICENSE.txt',
    'LICENSE-MIT.txt',
    'LICENSE-MIT',
    'LICENSE.MIT',
    'LICENCE',
    'LICENCE.md',
    'license.md',
    'license',
  ]
    .filter(Boolean)
    .map((candidate) => candidate.toLowerCase());

  const entries = await entriesByLowerName(packageDir);

  for (const candidate of candidates) {
    const match = entries.get(candidate);
    if (match) {
      return path.join(packageDir, match);
    }
  }
  return undefined;
}

/**
 * Resolve a dependency's NOTICE file case-insensitively. Apache-2.0 §4(d)
 * requires redistribution to retain NOTICE attributions when the work ships
 * a NOTICE file.
 *
 * 日本語
 * 依存パッケージの NOTICE ファイルを、大文字小文字を区別せずに探す。Apache-2.0 §4(d) は、
 * NOTICE ファイルを含む成果物を再配布する場合、その帰属表示を保持することを求めている。
 * 【補足】同名のディレクトリを誤って拾わないよう、stat でファイルであることも確認する。
 *
 * @param {string} packageDir - Directory containing the dependency's package.json（package.json があるディレクトリ）
 * @returns {Promise<string | undefined>} Absolute path to the NOTICE file, or undefined（NOTICE の絶対パス。無ければ undefined）
 */
export async function findNoticeFile(packageDir) {
  const candidates = ['notice', 'notice.txt', 'notice.md'];
  const entries = await entriesByLowerName(packageDir);

  for (const candidate of candidates) {
    const match = entries.get(candidate);
    if (match) {
      const matchPath = path.join(packageDir, match);
      const stat = await fs.stat(matchPath).catch(() => undefined);
      if (stat?.isFile()) {
        return matchPath;
      }
    }
  }
  return undefined;
}

/**
 * List supplementary license files kept in a package's top-level `licenses/`
 * directory (sorted for deterministic output). These are referenced from the
 * package's main license text (e.g. echarts' Apache LICENSE points at
 * licenses/LICENSE-d3 for its embedded d3-derived files) but were previously
 * never shipped with the notices. The match is exact-case on purpose: the
 * uppercase `LICENSES/` directory is the unrelated REUSE convention of
 * SPDX-keyed standard texts, which the package's own license entry already
 * covers.
 *
 * 日本語
 * パッケージのトップレベル `licenses/` ディレクトリにある補足ライセンスファイルを列挙する
 * （出力を毎回同じにするためソートする）。これらはパッケージ本体のライセンス本文から参照されている
 * （例: echarts の Apache LICENSE は、埋め込んだ d3 由来ファイルについて licenses/LICENSE-d3 を指している）
 * が、以前は notices に含まれていなかった。名前の一致は意図的に大文字小文字を区別している:
 * 大文字の `LICENSES/` ディレクトリは無関係な REUSE 規約（SPDX ID ごとの標準ライセンス本文置き場）であり、
 * パッケージ自身のライセンス項目で既にカバーされているため。
 *
 * @param {string} packageDir - Directory containing the dependency's package.json（package.json があるディレクトリ）
 * @returns {Promise<string[]>} Absolute paths of the supplementary license files（補足ライセンスファイルの絶対パス一覧）
 */
export async function findSupplementaryLicenseFiles(packageDir) {
  const dirEntries = await fs.readdir(packageDir).catch(() => []);
  if (!dirEntries.includes('licenses')) {
    return [];
  }
  const licensesDir = path.join(packageDir, 'licenses');
  const dirStat = await fs.stat(licensesDir).catch(() => undefined);
  if (!dirStat?.isDirectory()) {
    return [];
  }

  const filePaths = [];
  const files = (await fs.readdir(licensesDir).catch(() => []))
    .slice()
    .sort((a, b) => a.localeCompare(b));
  for (const file of files) {
    const filePath = path.join(licensesDir, file);
    const fileStat = await fs.stat(filePath).catch(() => undefined);
    if (fileStat?.isFile()) {
      filePaths.push(filePath);
    }
  }
  return filePaths;
}

/**
 * Normalize the package.json `repository` field to a display URL.
 *
 * Object-form values are returned unchanged (preserving the historical
 * output). String-form values — which npm allows as a full URL, a
 * `github:user/repo` shortcut, or a bare `user/repo` GitHub shorthand — are
 * expanded to an https URL so they are not dropped as "No repository found".
 *
 * 日本語
 * package.json の `repository` フィールドを表示用 URL に正規化する。
 *
 * オブジェクト形式の値は（従来の出力を保つため）url をそのまま返す。文字列形式の値は、npm では
 * 完全な URL・`github:user/repo` 形式・GitHub の短縮形 `user/repo` のいずれも許されるので、
 * "No repository found" として捨てられないよう https の URL に展開する。
 * 【補足】変換例:
 *   'git+https://github.com/a/b.git' → 'https://github.com/a/b.git'
 *   'github:a/b'                     → 'https://github.com/a/b'
 *   'git@github.com:a/b.git'         → 'https://github.com/a/b.git'（SCP 形式）
 *   'git://github.com/a/b'           → 'https://github.com/a/b'
 *   'a/b'                            → 'https://github.com/a/b'
 *
 * @param {string | {url?: string} | undefined} repository - The `repository` field from package.json（package.json の repository フィールド）
 * @returns {string | undefined} A display URL, or undefined when absent（表示用 URL。無ければ undefined）
 */
export function normalizeRepositoryUrl(repository) {
  if (typeof repository !== 'string') {
    return repository?.url;
  }

  let value = repository.trim();
  if (!value) {
    return undefined;
  }

  if (value.startsWith('git+') && /^git\+https?:/.test(value)) {
    value = value.slice('git+'.length);
  }
  if (value.startsWith('github:')) {
    return `https://github.com/${value.slice('github:'.length)}`;
  }
  const scpMatch = value.match(/^git@([^:]+):(.+)$/);
  if (scpMatch) {
    return `https://${scpMatch[1]}/${scpMatch[2]}`;
  }
  if (value.startsWith('git://')) {
    return `https://${value.slice('git://'.length)}`;
  }
  if (/^[\w.-]+\/[\w.-]+$/.test(value)) {
    return `https://github.com/${value}`;
  }
  return value;
}

/**
 * Produce fallback license text for packages that declare a known SPDX
 * license but ship no license file. Only exact MIT declarations use this
 * fallback; bundled packages with other licenses retain their original texts.
 *
 * 日本語
 * 既知の SPDX ライセンスを宣言しているがライセンスファイルを同梱していないパッケージ向けに、
 * 代替のライセンス本文を作る。この代替を使うのは厳密に MIT と宣言している場合だけで、
 * 他のライセンスの同梱パッケージは元の本文を保持する。
 * 【補足】author は文字列（"Name <email> (url)"）またはオブジェクト（{ name }）のどちらもあり得る。
 *
 * @param {unknown} license - The `license` field from package.json（package.json の license フィールド）
 * @param {unknown} author - The `author` field from package.json（package.json の author フィールド）
 * @returns {string | undefined} Fallback text, or undefined when no fallback applies（代替本文。該当しなければ undefined）
 */
export function getFallbackLicenseText(license, author) {
  if (typeof license !== 'string' || license.trim().toUpperCase() !== 'MIT') {
    return undefined;
  }
  const authorName =
    typeof author === 'string' && author.trim()
      ? // npm author strings may carry a trailing homepage in parentheses
        // ("Name <email> (url)"), which does not belong in a copyright line.
        // npm の author 文字列は末尾に括弧付きのホームページ URL を含むことがあり、著作権行には不要なので除去する。
        author.trim().replace(/\s*\([^)]*\)$/, '')
      : typeof author?.name === 'string' && author.name.trim()
        ? author.name.trim()
        : undefined;
  const copyrightLine = authorName ? `Copyright (c) ${authorName}\n\n` : '';
  return `Standard MIT license text (package declares MIT but ships no license file; copyright holder from package.json metadata).\n\n${copyrightLine}${MIT_FALLBACK_TEXT}`;
}

/**
 * Find where `packageName` resolves from `fromDir` by walking up the
 * node_modules chain the way Node.js does. This reads the installed tree
 * rather than a lockfile, so the notices describe what the extension actually
 * bundles, whichever package manager laid that tree out.
 *
 * 日本語
 * Node.js と同じ方法で node_modules の連鎖を上へ辿り、`fromDir` から `packageName` がどこに
 * 解決されるかを探す。ロックファイルではなく実際にインストールされたツリーを読むので、
 * どのパッケージマネージャー（npm / pnpm など）が配置したかに関係なく、拡張機能が実際に
 * バンドルするものを notices に記述できる。
 * 【補足】例: fromDir が /repo/node_modules/a なら
 *   /repo/node_modules/a/node_modules/<pkg> → /repo/node_modules/<pkg> → /node_modules/<pkg> の順に探す。
 * 見つかったら realpath（シンボリックリンク解決後の実パス）を返す。pnpm はシンボリックリンクを多用するため重要。
 *
 * @param {string} packageName - Package to find（探すパッケージ名）
 * @param {string} fromDir - Real directory of the package that depends on it（それに依存しているパッケージの実ディレクトリ）
 * @returns {Promise<{dir: string, manifest: object} | null>}
 */
async function resolveInstalled(packageName, fromDir) {
  let dir = fromDir;
  for (;;) {
    const candidate = path.join(dir, 'node_modules', packageName);
    try {
      const manifest = JSON.parse(
        await fs.readFile(path.join(candidate, 'package.json'), 'utf-8'),
      );
      return { dir: await fs.realpath(candidate), manifest };
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Recursively collect third-party dependencies from the installed tree,
 * resolving each one from the real location of the package that needs it.
 *
 * 日本語
 * インストール済みツリーからサードパーティ依存を再帰的に収集する。各依存は、それを必要とする
 * パッケージの実際の場所を基準に解決する。
 * 【補足】深さ優先探索。dependenciesMap は結果の蓄積先（キーは "name@version"）、
 * visitedDirs は無限ループ防止用の訪問済みセット。どちらも呼び出し側が渡して再帰全体で共有する。
 *
 * @param {string} packageName - Package to resolve（解決するパッケージ名）
 * @param {string} fromDir - Real directory to resolve from（解決の基準となる実ディレクトリ）
 * @param {Map<string, {name: string, version: string, dir: string}>} dependenciesMap - Accumulated results（蓄積される結果）
 * @param {Set<string>} visitedDirs - Installed directories already traversed（辿り済みのインストールディレクトリ）
 */
export async function collectDependencies(
  packageName,
  fromDir,
  dependenciesMap,
  visitedDirs,
) {
  const resolved = await resolveInstalled(packageName, fromDir);
  if (!resolved) {
    console.warn(
      `Warning: ${packageName} is not installed where ${fromDir} resolves it.`,
    );
    return;
  }

  const { dir, manifest } = resolved;

  // Traversal guard: keyed by real directory, not package name, so different
  // installed versions of the same package are each traversed once.
  // 走査ガード: キーをパッケージ名ではなく実ディレクトリにしているので、同じパッケージの
  // 異なるバージョンがインストールされていれば、それぞれ 1 回ずつ辿られる。
  if (visitedDirs.has(dir)) {
    return;
  }
  visitedDirs.add(dir);

  // A workspace package resolves outside every node_modules directory: follow
  // it for its third-party dependencies without listing it.
  // ワークスペース内のパッケージ（モノレポ内の自前パッケージ）は node_modules の外に解決される。
  // それ自体は一覧に載せず、そのサードパーティ依存を辿るためだけに追跡する。
  if (dir.split(path.sep).includes('node_modules')) {
    // Output dedup: emit each (name, version) pair once, even when the same
    // version is installed at multiple paths.
    // 出力の重複排除: 同じバージョンが複数のパスにインストールされていても、(name, version) の組は 1 回だけ出力する。
    const outputKey = `${packageName}@${manifest.version}`;
    if (!dependenciesMap.has(outputKey)) {
      dependenciesMap.set(outputKey, {
        name: packageName,
        version: manifest.version,
        dir,
      });
    }
  }

  const bundled = dir.split(path.sep).includes('node_modules')
    ? []
    : (manifest.bundledDevDependencies ?? []);
  for (const depName of [
    ...Object.keys(manifest.dependencies ?? {}),
    ...bundled,
  ]) {
    // Web Shell builds ExcelJS's browser sources without these Node-only branches.
    // Web Shell は ExcelJS のブラウザ向けソースをこれら Node 専用の依存なしでビルドするので、辿らない。
    if (
      packageName === 'exceljs' &&
      ['archiver', 'unzipper', 'tmp'].includes(depName)
    )
      continue;
    await collectDependencies(depName, dir, dependenciesMap, visitedDirs);
  }
}

// 【補足】NOTICES.txt 生成の本体。引数はオブジェクトの分割代入＋既定値の構文で、
// 何も渡さなければ拡張機能パッケージの dependencies を対象にする。
// bundledOnly = true のときは bundledDevDependencies を起点にし、未宣言・未インストールなら例外にする。
async function main({ packageDir = packagePath, bundledOnly = false } = {}) {
  const packageJsonPath = path.join(packageDir, 'package.json');
  const packageJsonContent = await fs.readFile(packageJsonPath, 'utf-8');
  const packageJson = JSON.parse(packageJsonContent);

  const allDependencies = new Map();
  const visitedDirs = new Set();
  const directDependencies = bundledOnly
    ? (packageJson.bundledDevDependencies ?? [])
    : Object.keys(packageJson.dependencies);

  if (bundledOnly) {
    if (directDependencies.length === 0)
      throw new Error('No bundled dependency seeds declared');
    for (const name of directDependencies) {
      if (!(await resolveInstalled(name, packageDir)))
        throw new Error(`Bundled dependency ${name} is not installed`);
    }
  }

  // Sequential on purpose: the traversal order is the file's order, and it
  // must not depend on which filesystem read finishes first.
  // 意図的に逐次処理にしている: 走査順がそのままファイル内の並び順になるため、
  // どのファイル読み込みが先に終わるかに左右されてはならない（並列化すると出力が毎回変わる）。
  for (const depName of directDependencies) {
    await collectDependencies(
      depName,
      packageDir,
      allDependencies,
      visitedDirs,
    );
  }

  const dependencyEntries = Array.from(allDependencies.values());

  const dependencyLicenses = await Promise.all(
    dependencyEntries.map(({ name, version, dir }) =>
      getDependencyLicense(name, version, dir),
    ),
  );

  let noticeText =
    'This file contains third-party software notices and license terms.\n\n';

  for (const dep of dependencyLicenses) {
    noticeText +=
      '============================================================\n';
    noticeText += `${dep.name}@${dep.version}\n`;
    noticeText += `(${dep.repository})\n\n`;
    noticeText += `${dep.license}\n\n`;
  }

  // Normalize line endings to LF. Third-party license files may use CRLF,
  // which would otherwise be embedded verbatim and produce spurious diffs
  // (the file is declared `eol=lf` in .gitattributes).
  // 改行コードを LF に統一する。サードパーティのライセンスファイルは CRLF の場合があり、
  // そのまま埋め込むと無意味な差分が出てしまう（このファイルは .gitattributes で `eol=lf` 指定）。
  noticeText = noticeText.replace(/\r\n/g, '\n');

  const noticeFilePath = path.join(packageDir, 'NOTICES.txt');
  await fs.writeFile(noticeFilePath, noticeText);
  console.log(`NOTICES.txt generated at ${noticeFilePath}`);
  console.log(`Total dependencies: ${dependencyLicenses.length}`);
}

// 【補足】環境変数 QWEN_SKIP_NOTICE_GENERATION が '1' / 'true' なら生成をスキップする
// （worktree の初期セットアップ時に毎回生成して時間がかかるのを避けるため）。
export async function runNoticeGeneration(env = process.env, options) {
  const skipGeneration = ['1', 'true'].includes(
    (env.QWEN_SKIP_NOTICE_GENERATION ?? '').toLowerCase(),
  );

  if (skipGeneration) {
    console.log(
      'Skipping VS Code notice generation during worktree bootstrap.',
    );
    return;
  }

  await main(options);
}

// Only run when executed directly (e.g. `npm run generate:notices`), not when
// imported by tests.
// 直接実行されたとき（例: `npm run generate:notices`）だけ動かし、テストから import されたときは動かさない。
// 【補足】Python の `if __name__ == '__main__':` に相当する ESM での書き方。
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const options =
    process.argv[2] === '--bundled'
      ? { packageDir: path.resolve(process.argv[3]), bundledOnly: true }
      : undefined;
  runNoticeGeneration(process.env, options).catch((error) => {
    console.error('Error generating NOTICES.txt:', error);
    process.exitCode = 1;
  });
}
