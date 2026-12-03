/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { getConfigHomeDir } from '../utils/paths.js';

// 【補足】このファイルの役割: /insights 機能のディスクキャッシュを扱う。
// `<configHome>/usage-data/` 配下に、セッションごとのメタデータ（meta/<sessionId>.json）と
// LLM 抽出結果のファセット（facets/<sessionId>.json）を JSON で保存する。
// scanner.ts（meta）と facetExtractor.ts（facets）から使われ、変更のないセッションを
// 再解析しないことで、LLM 呼び出しのコストと時間を節約する。
// また pipeline.ts は生成した HTML レポートもこの getCacheDir() 直下に書き出す。
const USAGE_DATA_DIR = 'usage-data';
const META_DIR = 'meta';
const FACETS_DIR = 'facets';

/**
 * Returns the base cache directory for insights data.
 * Path: `<configHome>/usage-data/`
 *
 * 日本語
 * insights データの基準キャッシュディレクトリを返す。
 * パス: `<configHome>/usage-data/`
 */
export function getCacheDir(): string {
  return path.join(getConfigHomeDir(), USAGE_DATA_DIR);
}

/**
 * Returns the meta cache directory.
 * Path: `<configHome>/usage-data/meta/`
 *
 * 日本語
 * メタデータ用キャッシュディレクトリを返す。
 * パス: `<configHome>/usage-data/meta/`
 */
export function getMetaCacheDir(): string {
  return path.join(getCacheDir(), META_DIR);
}

/**
 * Returns the facets cache directory.
 * Path: `<configHome>/usage-data/facets/`
 *
 * 日本語
 * ファセット用キャッシュディレクトリを返す。
 * パス: `<configHome>/usage-data/facets/`
 */
export function getFacetsCacheDir(): string {
  return path.join(getCacheDir(), FACETS_DIR);
}

/**
 * Reads a cached JSON value by key from the specified subdirectory.
 * Returns null if the cache entry does not exist or cannot be parsed.
 *
 * 日本語
 * 指定サブディレクトリからキーに対応するキャッシュ済み JSON 値を読み込む。
 * エントリが存在しない、またはパースできない場合は null を返す。
 *
 * 【補足】`<T>` はジェネリクス（Java と同様）。ただし `JSON.parse(raw) as T` は型アサーションで、
 * 実行時の検証は行わない（Java のキャストと違い、型が合わなくても例外にならない）。
 * subdir の `'meta' | 'facets'` は文字列リテラルのユニオン型で、これ以外の値はコンパイルエラーになる。
 */
export async function readCache<T>(
  subdir: 'meta' | 'facets',
  key: string,
): Promise<T | null> {
  const dir = subdir === 'meta' ? getMetaCacheDir() : getFacetsCacheDir();
  const filePath = path.join(dir, `${key}.json`);
  try {
    const raw = await fs.readFile(filePath, 'utf-8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/**
 * Writes a value to the cache as JSON.
 * Creates the directory structure if it does not exist.
 *
 * 日本語
 * 値を JSON としてキャッシュに書き込む。
 * ディレクトリ構造が存在しなければ作成する。
 */
export async function writeCache<T>(
  subdir: 'meta' | 'facets',
  key: string,
  value: T,
): Promise<void> {
  const dir = subdir === 'meta' ? getMetaCacheDir() : getFacetsCacheDir();
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `${key}.json`);
  await fs.writeFile(filePath, JSON.stringify(value, null, 2), 'utf-8');
}

/**
 * Checks whether a cache entry exists and is newer than the given timestamp.
 * Useful for invalidating stale entries when a transcript file has been updated.
 *
 * 日本語
 * キャッシュエントリが存在し、かつ指定タイムスタンプ以降に書かれたものかを判定する。
 * トランスクリプト（会話記録）ファイルが更新された際に、古いエントリを無効化するのに使う。
 *
 * 【補足】referenceTimestamp には通常トランスクリプト .jsonl の更新時刻（mtime）を渡す。
 * キャッシュファイルの mtime がそれ以上なら「会話が更新された後に作られたキャッシュ」なので有効とみなす。
 */
export async function isCacheFresh(
  subdir: 'meta' | 'facets',
  key: string,
  referenceTimestamp: number,
): Promise<boolean> {
  const dir = subdir === 'meta' ? getMetaCacheDir() : getFacetsCacheDir();
  const filePath = path.join(dir, `${key}.json`);
  try {
    const stat = await fs.stat(filePath);
    return stat.mtime.getTime() >= referenceTimestamp;
  } catch {
    return false;
  }
}
