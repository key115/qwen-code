/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { runLogger } from '../utils/runLogger.js';
import {
  addMarketplaceSource,
  loadKnownMarketplacesConfig,
  marketplaceSourcesEqual,
  replaceMarketplaceSource,
  type KnownMarketplace,
} from './management/marketplaceManager.js';
import {
  isLocalMarketplaceSource,
  type KnownMarketplacesFile,
  type MarketplaceSource,
} from './schemas.js';

// 【補足】このファイルの役割: 設定ファイルに宣言されたマーケットプレイス（extraKnownMarketplaces）と、
// 実際にこのマシンへ取り込み済み（materialized）のマーケットプレイス（known_marketplaces.json）を
// 突き合わせ、足りないものを追加し、取得元が変わったものを更新する「リコンサイル（reconcile: 差分調整）」処理。
// Kubernetes のように「宣言された望ましい状態」に実体を近づける考え方で、既存のものを削除はしない。
// 主な呼び出し元: plugins/headlessPluginInstall.ts（起動時の自動セットアップ）。
// 構成: diffMarketplaces（I/O 無しの純粋な差分計算）→ reconcileMarketplaces（実際の追加/更新）。

// ---------------------------------------------------------------------------
// Types
// （型定義）
// ---------------------------------------------------------------------------

/**
 * A marketplace declared in settings (extraKnownMarketplaces).
 * （設定（extraKnownMarketplaces）で宣言されたマーケットプレイス）
 */
export interface DeclaredMarketplace {
  name: string;
  source: MarketplaceSource;
  /** When true the source was inferred as a fallback and should not be
   *  compared against the materialized source for freshness.
   *  （true の場合、source は代替として推測されたものなので、最新かどうかの判定で
   *  取り込み済みの source と比較してはならない） */
  sourceIsFallback?: boolean;
}

export interface MarketplaceDiff {
  /** Declared in settings but not present in known_marketplaces.json. （設定で宣言されているが known_marketplaces.json に無いもの） */
  missing: string[];
  /** Present in both but source differs. （両方にあるが取得元が異なるもの） */
  sourceChanged: Array<{
    name: string;
    declaredSource: MarketplaceSource;
    materializedSource: MarketplaceSource;
  }>;
  /** Present in both with matching source. （両方にあり取得元も一致するもの） */
  upToDate: string[];
}

export interface ReconcileOptions {
  /** Return true to skip a marketplace (e.g., local paths that don't exist). （true を返すとそのマーケットプレイスをスキップする。例: 存在しないローカルパス） */
  skip?: (name: string, source: MarketplaceSource) => boolean;
  /** Progress events for UI feedback. （UI に進捗を表示するためのイベント通知） */
  onProgress?: (event: ReconcileProgressEvent) => void;
  /** Project root for resolving relative local paths. （相対ローカルパスを解決する基準となるプロジェクトルート） */
  projectRoot?: string;
}

type ReconcileAction = 'install' | 'update';

// 【補足】進捗イベントは type で種類を区別する判別可能ユニオン。'failed' のときだけ error を持つ。
export type ReconcileProgressEvent =
  | { type: 'installing'; name: string; action?: ReconcileAction }
  | { type: 'installed'; name: string; action?: ReconcileAction }
  | {
      type: 'failed';
      name: string;
      error: string;
      action?: ReconcileAction;
    };

// 【補足】リコンサイル結果。installed: 新規追加、updated: 取得元を差し替え、failed: 失敗、
// upToDate: 変更不要、skipped: skip 関数または存在しないローカルパスで飛ばしたもの。
export interface ReconcileResult {
  installed: string[];
  updated: string[];
  failed: Array<{ name: string; error: string }>;
  upToDate: string[];
  skipped: string[];
}

// ---------------------------------------------------------------------------
// Pure diff
// （純粋な差分計算: ファイル I/O を行わない）
// ---------------------------------------------------------------------------

/**
 * Compare declared marketplaces (from settings) against materialized state
 * (known_marketplaces.json) and classify each into missing / sourceChanged / upToDate.
 *
 * 日本語
 * 設定で宣言されたマーケットプレイスと取り込み済みの状態（known_marketplaces.json）を比較し、
 * それぞれを missing（未取り込み）/ sourceChanged（取得元変更）/ upToDate（最新）に分類する。
 * 【補足】ローカルパスは比較前に絶対パス化するので、同じディレクトリを別の cwd から相対指定しても一致とみなす。
 */
export function diffMarketplaces(
  declared: Record<string, DeclaredMarketplace>,
  materialized: KnownMarketplacesFile,
  opts?: { projectRoot?: string },
): MarketplaceDiff {
  const missing: string[] = [];
  const sourceChanged: MarketplaceDiff['sourceChanged'] = [];
  const upToDate: string[] = [];

  for (const [name, decl] of Object.entries(declared)) {
    const mat = materialized[name] as KnownMarketplace | undefined;

    if (!mat) {
      missing.push(name);
      continue;
    }

    // If the source was inferred as a fallback, presence alone is sufficient.
    // source が代替として推測されたものなら、存在するだけで十分（最新扱い）とする。
    if (decl.sourceIsFallback) {
      upToDate.push(name);
      continue;
    }

    const normalizedDeclared = normalizeSource(decl.source, opts?.projectRoot);
    const normalizedMaterialized = normalizeSource(
      mat.source,
      opts?.projectRoot,
    );

    if (!marketplaceSourcesEqual(normalizedDeclared, normalizedMaterialized)) {
      sourceChanged.push({
        name,
        declaredSource: decl.source,
        materializedSource: mat.source,
      });
    } else {
      upToDate.push(name);
    }
  }

  return { missing, sourceChanged, upToDate };
}

// ---------------------------------------------------------------------------
// Reconcile (I/O)
// （リコンサイル本体: ネットワーク・ファイル I/O を伴う）
// ---------------------------------------------------------------------------

/**
 * Reconcile declared marketplaces against materialized state.
 *
 * Idempotent: running it twice with the same inputs produces the same result.
 * Additive: never removes existing marketplaces.
 *
 * 日本語
 * 宣言されたマーケットプレイスを取り込み済みの状態と照合して調整する。
 *
 * 冪等（idempotent）: 同じ入力で 2 回実行しても結果は同じ。
 * 追加のみ（additive）: 既存のマーケットプレイスを削除することはない。
 *
 * 【補足】処理の流れ:
 *   1. known_marketplaces.json を読み、diffMarketplaces で差分を求める。
 *   2. missing → 'install'、sourceChanged → 'update' の作業リストを作る。
 *   3. 1 件ずつ順に処理（skip 判定 → 存在しないローカルパスは飛ばす → 追加 or 差し替え）。
 *      失敗しても例外は外に投げず、result.failed に記録して次へ進む。
 */
export async function reconcileMarketplaces(
  declared: Record<string, DeclaredMarketplace>,
  opts?: ReconcileOptions,
): Promise<ReconcileResult> {
  const materialized = loadKnownMarketplacesConfig() as KnownMarketplacesFile;
  const diff = diffMarketplaces(declared, materialized, {
    projectRoot: opts?.projectRoot,
  });

  const result: ReconcileResult = {
    installed: [],
    updated: [],
    failed: [],
    upToDate: diff.upToDate,
    skipped: [],
  };

  // Collect work items: missing + sourceChanged
  // 作業項目を集める: 未取り込み + 取得元変更
  const workItems: Array<{
    name: string;
    source: MarketplaceSource;
    action: ReconcileAction;
  }> = [];

  for (const name of diff.missing) {
    const decl = declared[name];
    workItems.push({ name, source: decl.source, action: 'install' });
  }

  for (const item of diff.sourceChanged) {
    workItems.push({
      name: item.name,
      source: item.declaredSource,
      action: 'update',
    });
  }

  // Process sequentially (marketplace installs involve git clones / network)
  // 順番に処理する（マーケットプレイスの取り込みは git clone やネットワーク通信を伴うため並列にしない）
  for (const item of workItems) {
    // Skip filter (e.g., dead local paths)
    // スキップ判定（例: 既に存在しないローカルパス）
    if (opts?.skip?.(item.name, item.source)) {
      result.skipped.push(item.name);
      continue;
    }

    // Skip local sources pointing to non-existent paths
    // 存在しないパスを指すローカルソースはスキップする
    if (
      isLocalMarketplaceSource(item.source) &&
      !existsSync(item.source.path)
    ) {
      runLogger.log(
        `[Reconciler] Skipping local marketplace "${item.name}" — path does not exist: ${item.source.path}`,
      );
      result.skipped.push(item.name);
      continue;
    }

    opts?.onProgress?.({
      type: 'installing',
      name: item.name,
      action: item.action,
    });

    try {
      if (item.action === 'update') {
        // Source changed — fetch and persist the declared replacement.
        // 取得元が変わった — 宣言された新しい取得元から取得し、保存し直す。
        await replaceMarketplaceSource(item.name, item.source);
        result.updated.push(item.name);
      } else {
        // New marketplace — add it
        // 新しいマーケットプレイス — 追加する
        await addMarketplaceSource(item.name, item.source);
        result.installed.push(item.name);
      }
      opts?.onProgress?.({
        type: 'installed',
        name: item.name,
        action: item.action,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      runLogger.warn(
        `[Reconciler] Failed to ${item.action} marketplace "${item.name}": ${msg}`,
      );
      result.failed.push({ name: item.name, error: msg });
      opts?.onProgress?.({
        type: 'failed',
        name: item.name,
        error: msg,
        action: item.action,
      });
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Helpers
// （補助的な関数）
// ---------------------------------------------------------------------------

/**
 * Normalize a marketplace source for comparison.
 * Resolves relative local paths to absolute so that the same directory
 * referenced from different CWDs compares equal.
 *
 * 日本語
 * 比較のためにマーケットプレイスの取得元を正規化する。
 * 相対ローカルパスを絶対パスに解決し、異なる cwd から参照した同じディレクトリが等しいと判定されるようにする。
 * 【補足】基準は projectRoot、無ければ process.cwd()。ローカル以外（git/github/url）はそのまま返す。
 */
function normalizeSource(
  source: MarketplaceSource,
  projectRoot?: string,
): MarketplaceSource {
  if (!isLocalMarketplaceSource(source)) {
    return source;
  }

  const base = projectRoot ?? process.cwd();
  return {
    ...source,
    path: resolve(base, source.path),
  };
}
