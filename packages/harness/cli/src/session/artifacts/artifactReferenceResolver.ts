/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SDKArtifactInfo } from '@qwen-code/core';

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { artifactMimeForPath } from './artifactFileTypes.js';

import type { ArtifactClassification } from './artifactRegistryState.js';

// 【補足】このファイルの役割: ツール結果やモデル出力に現れたファイル参照（パス文字列、
// Markdown リンクの href、file:// URL）を安全なローカルパスへ変換し、実在する通常ファイル
// であれば成果物エントリ（SDKArtifactInfo）を組み立てる。
// 主な利用元: artifactRegistry.ts の ArtifactRegistry（イベント処理・present・再検証のすべて）。
// セキュリティ上の要点:
//   - 外部 URL（http: 等）、クエリ・フラグメント付き、プロトコル相対（//host）は拒否する。
//   - realpath でシンボリックリンクを解決した正規パスで扱う。
//   - 表示用パス・ファイル名から制御文字や書式制御文字を除去し、UI 上の偽装を防ぐ。

// 【補足】Unicode の書式制御文字（Cf: 右から左への上書き U+202E 等）にマッチする正規表現。
// ファイル名の見た目を偽装する攻撃（拡張子を逆向きに見せる等）を防ぐために使う。
const FORMAT_CONTROL = /\p{Cf}/u;

interface ArtifactReferenceResolverOptions {
  workingDirectory: string;
  initialWorkspaceRoots: readonly string[];
}

interface ArtifactCandidateResolutionOptions {
  /** Skip automatic-discovery MIME eligibility for an explicit App snapshot. */
  // アプリから明示的に指定されたスナップショットでは、自動検出用の MIME 判定を省略する。
  allowUnknownMime?: boolean;
}

// 【補足】candidate が root 配下（root 自身を含む）にあるかを判定する。
// path.relative の結果が「..」で始まる、または絶対パス（別ドライブ等）なら外側と判断する。
function isInsideRoot(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

// 【補足】パスの 1 要素を表示用に無害化する。バックスラッシュ・C0/C1 制御文字・
// 書式制御文字を「_」に置き換え、「.」「..」のようにドットだけの名前も「_」で置き換える
// （表示上の親ディレクトリ参照に見えないようにするため）。
function sanitizePathSegment(segment: string): string {
  let sanitized = '';
  for (const character of segment) {
    const codePoint = character.codePointAt(0) ?? 0;
    sanitized +=
      character === '\\' ||
      codePoint <= 0x1f ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      FORMAT_CONTROL.test(character)
        ? '_'
        : character;
  }
  const safeDots = sanitized.replace(/^\.+$/, (dots) =>
    '_'.repeat(dots.length),
  );
  return safeDots || '_';
}

// 【補足】root からの相対パスを、無害化した要素を「/」で連結した表示用文字列にする
// （OS に関係なく区切りを「/」に統一）。
function safeRelativePath(root: string, candidate: string): string {
  return path
    .relative(root, candidate)
    .split(path.sep)
    .map(sanitizePathSegment)
    .join('/');
}

function safeAbsolutePath(candidate: string): string {
  const root = path.parse(candidate).root;
  return path.join(root, ...safeRelativePath(root, candidate).split('/'));
}

// 【補足】Markdown の href は「%20」などで URL エンコードされている場合があるのでデコードする。
// 不正なエンコード（例: 「%E0%A4%A」）で例外になったら undefined を返して候補から外す。
function decodeRegularHref(href: string): string | undefined {
  try {
    return decodeURIComponent(href);
  } catch {
    return undefined;
  }
}

// 【補足】file: 以外の href がローカルファイル参照として扱えないかを判定する。
// 空文字、NUL、「?」「#」、「//」始まり、「http:」等のスキーム付きは不可。
// ただし「C:/」「C:\」のような Windows の絶対パスはスキームと誤認しないよう除外している。
function isUnsafeNonFileHref(href: string): boolean {
  const isWindowsAbsolutePath = /^[a-z]:[\\/]/i.test(href);
  return (
    href.length === 0 ||
    href.includes('\0') ||
    href.includes('?') ||
    href.includes('#') ||
    href.startsWith('//') ||
    (!isWindowsAbsolutePath && /^[a-z][a-z\d+.-]*:/i.test(href))
  );
}

// 【補足】ファイル参照を成果物エントリへ解決するクラス。ワークスペースが切り替わると
// ArtifactRegistry.withMutationLock() で新しいインスタンスに作り直される。
export class ArtifactReferenceResolver {
  private readonly workingDirectory: string;
  // 【補足】ワークスペースルートの正規パス一覧。realpath は非同期なので、コンストラクタで
  // Promise のまま保持し、使う時点で await する（コンストラクタは async にできないため）。
  private readonly canonicalRoots: Promise<string[]>;

  constructor(options: ArtifactReferenceResolverOptions) {
    this.workingDirectory = path.resolve(options.workingDirectory);
    this.canonicalRoots = this.resolveInitialRoots(
      options.initialWorkspaceRoots,
    );
  }

  // 【補足】自動検出用。ローカルパスに変換でき、かつ成果物対象の拡張子なら候補パスを返す。
  localCandidateFromHref(href: string): string | undefined {
    const candidate = this.localPathFromHref(href);
    return candidate && artifactMimeForPath(candidate) ? candidate : undefined;
  }

  // 【補足】明示提示（present_files）用。拡張子による絞り込みをしない。
  localPresentationCandidateFromHref(href: string): string | undefined {
    return this.localPathFromHref(href);
  }

  // 【補足】href をローカルの絶対パスに変換する。
  //   - file: URL → ホストが空か localhost で、クエリ・フラグメントがない場合のみ許可
  //   - それ以外 → 安全性チェック → URL デコード → 再チェック → 相対なら作業ディレクトリ基準で解決
  // デコード後に再チェックするのは「%3F」等でエンコードして検査をすり抜けるのを防ぐため。
  private localPathFromHref(href: string): string | undefined {
    let candidate: string;
    if (/^file:/i.test(href)) {
      try {
        const url = new URL(href);
        const hostname = url.hostname.toLowerCase();
        if (
          url.protocol !== 'file:' ||
          (hostname.length > 0 && hostname !== 'localhost') ||
          url.search.length > 0 ||
          url.hash.length > 0
        ) {
          return undefined;
        }
        candidate = fileURLToPath(url);
        if (candidate.includes('\0')) return undefined;
      } catch {
        return undefined;
      }
    } else {
      if (isUnsafeNonFileHref(href)) return undefined;
      const decoded = decodeRegularHref(href);
      if (decoded === undefined || isUnsafeNonFileHref(decoded)) {
        return undefined;
      }
      candidate = path.isAbsolute(decoded)
        ? decoded
        : path.resolve(this.workingDirectory, decoded);
    }

    return candidate;
  }

  // 【補足】候補パスを実ファイルと照合し、成果物エントリを作る。存在しない・通常ファイルで
  // ない・対象外の MIME（'changed' 分類で allowUnknownMime でない場合）なら undefined。
  // 処理: (1) 拡張子の事前チェック → (2) realpath + stat → (3) 正規パスで MIME 再判定
  // → (4) どのワークスペースルート配下かを求めて表示用パスを決定 → (5) エントリを組み立て。
  // ルート外のファイルは relative_path を持たず、無害化した絶対パスを表示に使う。
  async resolveCandidate(
    candidate: string,
    classification: ArtifactClassification = { kind: 'presented' },
    options: ArtifactCandidateResolutionOptions = {},
  ): Promise<SDKArtifactInfo | undefined> {
    if (
      options.allowUnknownMime !== true &&
      classification.kind !== 'presented' &&
      !artifactMimeForPath(candidate)
    ) {
      return undefined;
    }

    let canonicalPath: string;
    // 【補足】`Awaited<ReturnType<typeof fs.stat>>` は「fs.stat の戻り値 Promise を解決した型」を
    // 関数定義から逆算する型演算（型を直接 import せずに済む）。
    let stats: Awaited<ReturnType<typeof fs.stat>>;
    try {
      canonicalPath = await fs.realpath(candidate);
      stats = await fs.stat(canonicalPath);
    } catch {
      return undefined;
    }
    if (!stats.isFile()) return undefined;

    const mime = artifactMimeForPath(canonicalPath);
    if (
      !mime &&
      options.allowUnknownMime !== true &&
      classification.kind !== 'presented'
    ) {
      return undefined;
    }

    const containingRoot = (await this.canonicalRoots).find((root) =>
      isInsideRoot(canonicalPath, root),
    );
    const relativePath = containingRoot
      ? safeRelativePath(containingRoot, canonicalPath)
      : undefined;
    return {
      path: canonicalPath,
      display_path: relativePath ?? safeAbsolutePath(canonicalPath),
      name: sanitizePathSegment(path.basename(canonicalPath)),
      ...classification,
      ...(relativePath === undefined ? {} : { relative_path: relativePath }),
      size: stats.size,
      ...(mime === undefined ? {} : { mime }),
      mtime: stats.mtimeMs,
    };
  }

  private async resolveInitialRoots(
    roots: readonly string[],
  ): Promise<string[]> {
    const canonicalRoots: string[] = [];
    for (const root of roots) {
      try {
        const canonicalRoot = await fs.realpath(path.resolve(root));
        if (!canonicalRoots.includes(canonicalRoot)) {
          canonicalRoots.push(canonicalRoot);
        }
      } catch {
        // A missing initial workspace root cannot provide relative display paths.
        // 初期ワークスペースのルートがなければ、表示用の相対パスを算出できない。
      }
    }
    return canonicalRoots;
  }
}
