/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The structural half of the serve side's `LedgerSweepUnprovenError`: the
 * acp-integration boundary forbids importing from `serve/`, so any side
 * that only needs to READ a quarantine reason's ledger names and outstanding
 * group counts judges the shape instead of the class. The serve module
 * stays the producer's canonical definition.
 *
 * 日本語
 * serve 側の `LedgerSweepUnprovenError` の「構造（shape）だけ」を表す部分。acp-integration 層は
 * `serve/` からの import を禁止されているため、隔離（quarantine）理由に含まれる台帳（ledger）名と
 * 未処理グループ数を「読む」だけの側は、クラスではなく形で判定する。
 * 生成側の正式な定義は引き続き serve モジュールにある。
 *
 * 【補足】このファイルの役割: レイヤー境界をまたいでエラー情報を扱うための構造的型と型ガード。
 * TypeScript は構造的型付け（structural typing）なので、クラスを import しなくても
 * 同じプロパティを持つかどうかで判定できる（Java の instanceof とは異なる）。
 * 呼び出し元: packages/cli/src/acp-integration/acpAgent.ts（failures.filter(isUnprovenSweepReport)）。
 * 実装側: packages/cli/src/serve/managed-runtime-ledger.ts の LedgerSweepUnprovenError が `implements` する。
 */
export interface UnprovenSweepReport {
  readonly workFile: string;
  readonly remaining: readonly unknown[];
}

/** Whether an arbitrary failure carries the structural sweep-report shape. （任意の失敗値が、上記スイープレポートの構造を持つかどうか） */
// 【補足】戻り値型 `failure is UnprovenSweepReport` は型ガード（type guard）。true を返した後の
// 呼び出し側では failure が UnprovenSweepReport 型として扱える（Java のキャスト不要な instanceof に近い）。
export function isUnprovenSweepReport(
  failure: unknown,
): failure is UnprovenSweepReport {
  return (
    typeof failure === 'object' &&
    failure !== null &&
    typeof (failure as { workFile?: unknown }).workFile === 'string' &&
    Array.isArray((failure as { remaining?: unknown }).remaining)
  );
}
