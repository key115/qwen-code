/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Structured storage operations for the auto-memory system.
 *
 * Provides read-only helpers for the memory directory. Write operations
 * are performed by the agent directly via Write/Edit tools.
 *
 * 日本語
 * 自動メモリ（auto-memory）システムの、構造化されたストレージ操作。
 *
 * メモリディレクトリに対する読み取り専用のヘルパーを提供する。書き込みは
 * エージェントが Write/Edit ツールで直接行う。
 *
 * 【補足】このファイルの役割: メモリディレクトリの場所の決定（USER: `~/.qwen/memory/`、
 * PROJECT: `~/.qwen/projects/{proj}/memory/`）、パスがメモリ内かの判定、
 * フロントマターの簡易パース、ファイル一覧の取得など。
 * 主な呼び出し元: tools/read-file.ts（古さの注記）、tools/write-file.ts・tools/edit.ts
 * （validateAutoMemoryWriteScope による保存先チェック）、memory-index.ts、auto-memory-prompt.ts。
 * 【注意: 実装との差異】「読み取り専用」とあるが、ensureAutoMemoryDir()（mkdir）と
 * deleteMemoryFile()（unlink）という書き込み系の関数も含まれている。
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { getConfigHomeDir } from '../utils/paths.js';
import { FRONTMATTER_REGEX } from '../utils/frontmatterParsers.js';
import type { MemoryEntry, MemoryType } from './types.js';
import type { Storage } from '../config/storage.js';
import type { Config } from '../config/config.js';

/**
 * Name of the per-root memory index file. Exported so consumers (e.g. the
 * background extraction counter) can exclude mechanical index touches from the
 * set of "saved memories" — the user-visible memory is the topic file, not the
 * MEMORY.md pointer update.
 *
 * 日本語
 * 各ルートにあるメモリ索引ファイルの名前。利用側（例: バックグラウンド抽出のカウンター）が、
 * 機械的な索引の更新を「保存されたメモリ」の集計から除外できるようにエクスポートしている。
 * ユーザーにとってのメモリは個別のトピックファイルであって、MEMORY.md のポインタ更新ではないため。
 */
export const MEMORY_INDEX_FILENAME = 'MEMORY.md';
// 【補足】フロントマターの type の妥当性チェック用。`new Set<MemoryType>(...)` はジェネリクスで要素型を指定している。
const VALID_MEMORY_TYPES = new Set<MemoryType>([
  'user',
  'feedback',
  'project',
  'reference',
]);

/** The scope a memory root belongs to: cross-project (`user`) or per-project. （メモリルートが属するスコープ: プロジェクト横断（`user`）か、プロジェクト単位か） */
export type MemoryScope = 'user' | 'project';

/** A resolved auto-memory root: its scope plus absolute directory path. （解決済みの自動メモリルート: スコープとディレクトリの絶対パスの組） */
export interface ScopedAutoMemoryDir {
  scope: MemoryScope;
  dir: string;
  legacy?: boolean;
}

/**
 * Returns the PROJECT-scope auto-memory directory for the current project:
 * `~/.qwen/projects/{proj}/memory/` (flat, no `auto/` subdir). This root is
 * shared with the experimental skill-extraction service's artifacts
 * (`skills/`, `.extraction.lock`, `.extraction-state.json`); those never
 * collide with memory topic files because the listing helpers below only pick
 * up top-level `.md` files (excluding `MEMORY.md` and dotfiles). See
 * docs/design/cross-session-memory-dual-root.md §9.
 *
 * 日本語
 * 現在のプロジェクトの PROJECT スコープの自動メモリディレクトリを返す:
 * `~/.qwen/projects/{proj}/memory/`（フラット構造で `auto/` サブディレクトリは無い）。
 * このルートは実験的なスキル抽出サービスの成果物（`skills/`、`.extraction.lock`、
 * `.extraction-state.json`）と共有されている。ただし下の一覧取得ヘルパーはトップレベルの
 * `.md` ファイル（`MEMORY.md` とドットファイルを除く）だけを拾うので、メモリのトピック
 * ファイルと衝突することはない。docs/design/cross-session-memory-dual-root.md §9 を参照。
 */
export function getAutoMemoryDir(storage: Storage): string {
  return storage.getProjectMemoryTempDir();
}

/**
 * Returns the USER-scope (cross-project) auto-memory directory:
 * `~/.qwen/memory/` (flat, no `auto/` subdir). Symmetric with the per-project
 * root so that topic-file resolution and staleness logic work identically
 * across scopes.
 *
 * 日本語
 * USER スコープ（プロジェクト横断）の自動メモリディレクトリを返す:
 * `~/.qwen/memory/`（フラット構造で `auto/` サブディレクトリは無い）。
 * プロジェクト単位のルートと対称な構造にして、トピックファイルの解決や古さの判定ロジックが
 * どちらのスコープでも同じように動くようにしている。
 */
export function getUserAutoMemoryDir(): string {
  return path.join(getConfigHomeDir(), 'memory');
}

/**
 * Returns the independently enabled auto-memory roots in injection order.
 * USER precedes PROJECT when both scopes are active.
 *
 * 日本語
 * 個別に有効化された自動メモリのルートを、コンテキストへの注入順で返す。
 * 両方のスコープが有効なら USER が PROJECT より先になる。
 * 【補足】includeLegacyIndex が true なら、旧方式のプロジェクトメモリディレクトリ（存在すれば）も
 * legacy: true として加える。`config.isAutoMemoryProjectScopeEnabled?.() ?? true` は
 * 「メソッドが無い（古い Config 実装・テスト用モック）なら有効とみなす」という意味。
 */
export function getScopedAutoMemoryDirs(
  config: Config,
  options: { includeLegacyIndex?: boolean } = {},
): ScopedAutoMemoryDir[] {
  const dirs: ScopedAutoMemoryDir[] = [];
  if (config.isAutoMemoryUserScopeEnabled()) {
    dirs.push({ scope: 'user', dir: getUserAutoMemoryDir() });
  }
  if (config.isAutoMemoryProjectScopeEnabled?.() ?? true) {
    const legacyDir = options.includeLegacyIndex
      ? config.storage.getLegacyProjectMemoryDir?.()
      : undefined;
    if (legacyDir) {
      dirs.push({ scope: 'project', dir: legacyDir, legacy: true });
    }
    dirs.push({ scope: 'project', dir: getAutoMemoryDir(config.storage) });
  }
  return dirs;
}

/**
 * Returns every local auto-memory root the CLI knows how to recognize. Unlike
 * getScopedAutoMemoryDirs(), this is for classifying file operations and deltas,
 * not for deciding which scopes are active for injection or generation.
 *
 * 日本語
 * CLI が認識できるローカルの自動メモリルートをすべて返す。getScopedAutoMemoryDirs() と違い、
 * これはファイル操作や差分の分類用であり、注入や生成でどのスコープが有効かを決めるためのものではない。
 * 【補足】無効化されたスコープも含むので、「無効なスコープへの書き込み」を検出してエラーにできる。
 */
export function getKnownAutoMemoryDirs(config: Config): ScopedAutoMemoryDir[] {
  return [
    { scope: 'user', dir: getUserAutoMemoryDir() },
    { scope: 'project', dir: getAutoMemoryDir(config.storage) },
  ];
}

/**
 * Returns true if `absolutePath` is inside any active auto-memory root.
 * Used by the Read tool to attach staleness notes and by the Write tool to
 * scope-validate memory writes. Honors USER scope when enabled.
 *
 * 日本語
 * `absolutePath` が有効な自動メモリルートのどれかの内側にあれば true を返す。
 * Read ツールが古さの注記を付けるため、Write ツールがメモリ書き込みのスコープ検証のために使う。
 * USER スコープが有効ならそれも対象にする。
 * 【補足】path.relative() で相対パスを求め、'..' で始まらず絶対パスでもなければ「内側」と判定する
 * （ディレクトリトラバーサル対策の定番の書き方。ルートそのもの（rel === ''）は除外）。
 */
export function isAutoMemoryFile(
  absolutePath: string,
  config: Config,
): boolean {
  const normalized = path.normalize(absolutePath);
  return getScopedAutoMemoryDirs(config).some(({ dir }) => {
    const rel = path.relative(dir, normalized);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  });
}

/**
 * Extracts the literal `type:` value from a memory file's frontmatter, or
 * undefined when there is no frontmatter / no `type` line. Unlike
 * {@link parseMemoryFileContent}, this does NOT coerce a missing or invalid
 * type to `'project'` — scope validation must treat "no declared type" as a
 * floating memory the model is free to route, not a pinned project memory.
 *
 * 日本語
 * メモリファイルのフロントマターから `type:` の値をそのまま取り出す。フロントマターや
 * `type` 行が無ければ undefined。{@link parseMemoryFileContent} と違い、type が無い・不正な場合に
 * `'project'` へ置き換えない。スコープ検証では「type 宣言なし」を、スコープが固定された
 * project メモリではなく、モデルが自由に振り分けてよい浮動（floating）メモリとして扱う必要があるため。
 */
export function getFrontmatterMemoryType(content: string): string | undefined {
  const match = content.match(FRONTMATTER_REGEX);
  if (!match) return undefined;
  const frontmatterBlock = match[1] ?? '';
  for (const line of frontmatterBlock.split('\n')) {
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;
    if (line.slice(0, colonIdx).trim() !== 'type') continue;
    const value = line.slice(colonIdx + 1).trim();
    return value || undefined;
  }
  return undefined;
}

/**
 * Layer-two hard guard for auto-memory writes (see Phase B scope routing).
 *
 * Returns a corrective error string when a write is misrouted, or null when it
 * is allowed. Only the two PINNED types are enforced:
 *   - `type: user` must land in the USER root,
 *   - `type: project` must land in the PROJECT root.
 * Floating types (`feedback`/`reference`) and content with no declared type are
 * always allowed — their USER/PROJECT placement is a semantic judgment left to
 * the model (the layer-one prompt routing).
 *
 * A pinned type whose matching scope is disabled is rejected rather than being
 * written into the remaining active root. Paths outside active roots are not
 * handled here.
 *
 * 日本語
 * 自動メモリへの書き込みに対する第 2 層のハードガード（Phase B のスコープ振り分けを参照）。
 *
 * 書き込み先が誤っていれば修正を促すエラー文字列を、許可される場合は null を返す。
 * 強制するのはスコープが固定された 2 種類だけ:
 *   - `type: user` は USER ルートに置かなければならない
 *   - `type: project` は PROJECT ルートに置かなければならない
 * 浮動型（`feedback`/`reference`）と type 宣言のない内容は常に許可する。それらを USER と
 * PROJECT のどちらに置くかは意味的な判断であり、モデル（第 1 層のプロンプトによる振り分け）に任せる。
 *
 * 固定型に対応するスコープが無効な場合、残りの有効なルートへ書き込ませるのではなく拒否する。
 * 有効なルートの外にあるパスはここでは扱わない。
 *
 * 【補足】呼び出し元: tools/write-file.ts と tools/edit.ts。戻り値のエラー文字列はそのまま
 * ツール結果としてモデルに返り、モデルが正しいディレクトリへ書き直せるようにする。
 * 第 1 層はプロンプト（memory-generation-prompt.ts の振り分け説明）、第 2 層がこのコード上の強制。
 */
export function validateAutoMemoryWriteScope(
  absolutePath: string,
  content: string,
  config: Config,
): string | null {
  const activeDirs = getScopedAutoMemoryDirs(config);
  const knownDirs = getKnownAutoMemoryDirs(config);
  const normalized = path.normalize(absolutePath);
  const target = knownDirs.find(({ dir }) => {
    const rel = path.relative(dir, normalized);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  });
  if (!target) return null; // not an auto-memory file （自動メモリのファイルではない）

  if (!activeDirs.some(({ scope }) => scope === target.scope)) {
    return `The ${target.scope}-scope auto-memory directory is disabled.`;
  }

  const pinnedType = getFrontmatterMemoryType(content);
  if (pinnedType !== 'user' && pinnedType !== 'project') return null; // floating （浮動型なので許可）
  if (pinnedType === target.scope) return null; // correctly routed （正しい振り分け）

  const correctDir = activeDirs.find((d) => d.scope === pinnedType)?.dir;
  return (
    `Memory of \`type: ${pinnedType}\` must be saved in the ${pinnedType}-scope ` +
    `auto-memory directory, not the ${target.scope}-scope one. ` +
    (correctDir
      ? `Write it under \`${correctDir}/\` instead.`
      : `The ${pinnedType}-scope directory is not active.`)
  );
}

/**
 * Ensures the auto-memory directory exists.
 *
 * 日本語
 * 自動メモリのディレクトリが存在することを保証する（recursive: true なので既存でもエラーにならない）。
 */
export async function ensureAutoMemoryDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
}

/**
 * Parses a memory file's frontmatter and body into a MemoryEntry.
 *
 * 日本語
 * メモリファイルを読み込み、フロントマターと本文を解析して MemoryEntry にする。
 */
export async function readMemoryFile(filePath: string): Promise<MemoryEntry> {
  const raw = await fs.readFile(filePath, 'utf8');
  return parseMemoryFileContent(raw, filePath);
}

/**
 * Parses raw file content into a MemoryEntry.
 *
 * 日本語
 * ファイルの生の内容を解析して MemoryEntry にする。
 * 【補足】フロントマターが無ければ、ファイル名を name、type を 'project' とみなす。
 * type が不正・欠落の場合も 'project' に丸める（getFrontmatterMemoryType() とは扱いが違う点に注意）。
 */
export function parseMemoryFileContent(
  raw: string,
  filePath?: string,
): MemoryEntry {
  const match = raw.match(FRONTMATTER_REGEX);
  if (!match) {
    return {
      name: filePath ? path.basename(filePath, '.md') : 'unknown',
      description: '',
      type: 'project',
      filePath,
      content: raw.trim(),
    };
  }

  const frontmatterBlock = match[1] ?? '';
  const body = match[2] ?? '';

  // Simple YAML key-value parser (avoids js-yaml dependency for lightweight use)
  // 簡易的な YAML の key: value パーサー（軽量に使うため js-yaml への依存を避けている）。
  // 【補足】ネストは解釈しないので、`metadata:` の下の `  type: user` も trim 後に `type` キーとして拾われる。
  const fm: Record<string, string> = {};
  for (const line of frontmatterBlock.split('\n')) {
    const colonIdx = line.indexOf(':');
    if (colonIdx > 0) {
      const key = line.slice(0, colonIdx).trim();
      const value = line.slice(colonIdx + 1).trim();
      fm[key] = value;
    }
  }

  const parsedType = fm['type'] as MemoryType;

  return {
    name: fm['name'] || (filePath ? path.basename(filePath, '.md') : 'unknown'),
    description: fm['description'] || '',
    type: VALID_MEMORY_TYPES.has(parsedType) ? parsedType : 'project',
    filePath,
    content: body.trim(),
  };
}

/**
 * Lists all memory files in the auto-memory directory (excludes MEMORY.md).
 *
 * 日本語
 * 自動メモリディレクトリ内のすべてのメモリファイルを一覧にする（MEMORY.md は除く）。
 * 【補足】ディレクトリが無ければ空配列。各ファイルは並列に読み込み、読めなかったものは除外する。
 * `(r): r is MemoryEntry => r !== null` は型ガード付きの filter で、結果の型から null を取り除く。
 */
export async function listMemoryFiles(dir: string): Promise<MemoryEntry[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return [];
  }

  const mdFiles = entries.filter(
    (f) =>
      f.endsWith('.md') && f !== MEMORY_INDEX_FILENAME && !f.startsWith('.'),
  );

  const results = await Promise.all(
    mdFiles.map(async (filename) => {
      const filePath = path.join(dir, filename);
      try {
        return await readMemoryFile(filePath);
      } catch {
        return null;
      }
    }),
  );

  return results.filter((r): r is MemoryEntry => r !== null);
}

/**
 * Lists just the filenames in the auto-memory directory (no content parsing).
 * Use this when you only need names, not full MemoryEntry data.
 *
 * 日本語
 * 自動メモリディレクトリ内のファイル名だけを一覧にする（内容は解析しない）。
 * MemoryEntry の全データではなく名前だけが必要なときに使う。
 */
export async function listMemoryFileNames(dir: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return [];
  }
  return entries.filter(
    (f) =>
      f.endsWith('.md') && f !== MEMORY_INDEX_FILENAME && !f.startsWith('.'),
  );
}

/**
 * Deletes a memory file by path.
 *
 * 日本語
 * パスを指定してメモリファイルを削除する。
 */
export async function deleteMemoryFile(filePath: string): Promise<void> {
  await fs.unlink(filePath);
}

/**
 * Returns the path to the MEMORY.md index file.
 *
 * 日本語
 * MEMORY.md 索引ファイルのパスを返す。
 */
export function getMemoryIndexPath(dir: string): string {
  return path.join(dir, MEMORY_INDEX_FILENAME);
}
