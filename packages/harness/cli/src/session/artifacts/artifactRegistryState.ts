/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SDKArtifactInfo } from '@qwen-code/core';

import * as path from 'node:path';

// 【補足】このファイルの役割: 成果物レジストリ（artifactRegistry.ts）の永続化形式を定義し、
// 保存用 JSON へのシリアライズと、読み込んだ値の厳格な検証（パース）を行う。
// 永続化データは外部ファイル由来で壊れている可能性があるため、unknown として受け取り、
// 少しでも想定外なら 'unknown' 状態を返して呼び出し側（ArtifactRegistry.initialize()）に
// 復元をあきらめさせる設計になっている。

// 【補足】保存形式のバージョン。一致しないデータは解釈せず 'unknown' として扱う。
const PERSISTENCE_VERSION = 1;

// 【補足】成果物の分類。判別可能なユニオン型（discriminated union）で、kind の値で形が決まる。
// - 'changed': ツールで作成・編集されたファイル（追加/削除行数と新規作成かどうかを持つ）
// - 'presented': present_files ツールで明示的にユーザーへ提示されたファイル
// `if (c.kind === 'changed')` と書くと、その分岐内では additions 等に安全にアクセスできる。
export type ArtifactClassification =
  | {
      kind: 'changed';
      additions: number;
      deletions: number;
      is_new: boolean;
    }
  | { kind: 'presented' };

export interface PersistedArtifactRegistryState {
  version: 1;
  records: PersistedArtifactRegistryRecord[];
  /** Tool-result messages already included in an authoritative recovery snapshot.
   * Absent on ordinary TUI/SDK state; live observations are never suppressed.
   */
  // 復元元の正式なスナップショットに既に含まれているツール結果メッセージ。
  // 通常の TUI/SDK 状態には含まれず、ライブの観測結果を抑止することはない。
  coveredToolResultUuids?: string[];
}

// 【補足】保存用レコード。kind を省略したものが 'presented'、kind: 'changed' なら行数情報付き。
interface PersistedArtifactRegistryRecord {
  path: string;
  kind?: 'changed';
  additions?: number;
  deletions?: number;
  is_new?: boolean;
}

// 【補足】永続化先の抽象。実装は artifactRegistryStore.ts の
// SessionStateArtifactRegistryPersistence（テストではインメモリの偽実装）。
export interface ArtifactRegistryPersistence {
  load(): Promise<unknown>;
  save(state: PersistedArtifactRegistryState): Promise<void>;
}

// 【補足】パース結果。'known' は信頼できる状態（空も含む）、'unknown' は解釈不能で
// 使ってはいけない状態を表す。
export type ParsedArtifactRegistryState =
  | {
      state: 'known';
      records: Array<{
        path: string;
        classification: ArtifactClassification;
      }>;
      coveredToolResultUuids?: string[];
    }
  | { state: 'unknown' };

// 【補足】`value is Record<...>` は型ガード（type guard）。true を返した後の呼び出し側では
// value がその型として扱われる（Java の instanceof 後のキャストを関数化したもの）。
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

// 【補足】永続化データを検証して ParsedArtifactRegistryState に変換する。
//   - undefined（まだ何も保存されていない）→ 空の 'known'
//   - バージョン不一致・records が配列でない → 'unknown'
//   - coveredToolResultUuids が空文字や重複を含む → 'unknown'
//   - レコードのパスが絶対パスでない／NUL 文字を含む → 'unknown'（パス偽装対策）
//   - kind なしなのに行数情報がある、changed なのに行数が不正 → 'unknown'
// 1 件でも不正なら全体を 'unknown' にする（部分的に信じない）。
export function parseArtifactRegistryState(
  value: unknown,
): ParsedArtifactRegistryState {
  if (value === undefined) {
    return { state: 'known', records: [] };
  }
  if (
    !isRecord(value) ||
    value['version'] !== PERSISTENCE_VERSION ||
    !Array.isArray(value['records'])
  ) {
    return { state: 'unknown' };
  }

  const covered = value['coveredToolResultUuids'];
  if (
    covered !== undefined &&
    (!Array.isArray(covered) ||
      covered.some((uuid) => typeof uuid !== 'string' || uuid.length === 0) ||
      new Set(covered).size !== covered.length)
  )
    return { state: 'unknown' };

  const records: Array<{
    path: string;
    classification: ArtifactClassification;
  }> = [];
  for (const record of value['records']) {
    const persistedPath = isRecord(record)
      ? asString(record['path'])
      : undefined;
    if (
      persistedPath === undefined ||
      !path.isAbsolute(persistedPath) ||
      persistedPath.includes('\0')
    ) {
      return { state: 'unknown' };
    }
    const kind = record['kind'];
    if (kind === undefined) {
      if (
        record['additions'] !== undefined ||
        record['deletions'] !== undefined ||
        record['is_new'] !== undefined
      ) {
        return { state: 'unknown' };
      }
      records.push({
        path: persistedPath,
        classification: { kind: 'presented' },
      });
      continue;
    }
    const additions = asNonNegativeInteger(record['additions']);
    const deletions = asNonNegativeInteger(record['deletions']);
    const isNew = record['is_new'];
    if (
      kind !== 'changed' ||
      additions === undefined ||
      deletions === undefined ||
      typeof isNew !== 'boolean'
    ) {
      return { state: 'unknown' };
    }
    records.push({
      path: persistedPath,
      classification: {
        kind,
        additions,
        deletions,
        is_new: isNew,
      },
    });
  }
  return {
    state: 'known',
    records,
    ...(covered === undefined ? {} : { coveredToolResultUuids: [...covered] }),
  };
}

// 【補足】SDK 形式の成果物エントリから分類部分だけを取り出す。再検証（resolveCandidate）時に
// 元の分類を引き継ぐために artifactRegistry.ts から呼ばれる。
export function classificationFromArtifactEntry(
  entry: SDKArtifactInfo,
): ArtifactClassification {
  return entry.kind === 'changed'
    ? {
        kind: 'changed',
        additions: entry.additions,
        deletions: entry.deletions,
        is_new: entry.is_new,
      }
    : { kind: 'presented' };
}

// 【補足】現在のエントリ一覧を保存形式へ変換する。パスと分類だけを保存し、サイズや
// mtime などのメタデータは復元時にファイルシステムから取り直す（古い値を信じないため）。
export function serializeArtifactRegistryState(
  entries: readonly SDKArtifactInfo[],
  coveredToolResultUuids: readonly string[] = [],
): PersistedArtifactRegistryState {
  return {
    version: PERSISTENCE_VERSION,
    records: entries.map((entry) =>
      entry.kind === 'changed'
        ? {
            path: entry.path,
            kind: 'changed',
            additions: entry.additions,
            deletions: entry.deletions,
            is_new: entry.is_new,
          }
        : { path: entry.path },
    ),
    ...(coveredToolResultUuids.length === 0
      ? {}
      : { coveredToolResultUuids: [...coveredToolResultUuids] }),
  };
}
