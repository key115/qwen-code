/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared input check flows for the file tools.
 *
 * Read, Glob and Grep are the same read-shaped check; Write, Edit and
 * NotebookEdit are the same write-shaped check. Each tool keeps its own
 * checker entry under `checkers/`; the flow they share lives here.
 *
 * Both are thin: they find the path in their tool's input shape and hand it to
 * the path pipeline in `filesystem-permissions/filesystem.ts`, which owns rule
 * matching, the workspace boundary, symlink resolution and the dangerous-path
 * safety net.
 *
 * The tool-level rules are applied first, so a bare `Read` or `Edit` rule settles
 * the call without any path being examined.
 *
 * 日本語
 * ファイル系ツールが共有する入力チェックの流れ。
 *
 * Read・Glob・Grep は同じ「読み取り型」のチェック、Write・Edit・NotebookEdit は同じ
 * 「書き込み型」のチェック。各ツールは `checkers/` 配下に自分のチェッカーを持ち、共通の流れはここに置く。
 *
 * どちらも薄い処理で、ツールの入力形式からパスを見つけて `filesystem-permissions/filesystem.ts`
 * のパス処理パイプラインに渡すだけ。ルール照合、ワークスペース境界、シンボリックリンクの解決、
 * 危険パスの安全網はすべてそちらが担う。
 *
 * ツールレベルのルールが先に適用されるので、括弧なしの `Read` や `Edit` ルールがあれば、
 * パスを一切調べずに結論が出る。
 */

import type { ToolCheckContext } from '../../permissions/manager/decision/index.js';
import {
  checkReadPermissionForPath,
  checkWritePermissionForPath,
  getPathsForPermissionCheck,
} from '../filesystem-permissions/filesystem.js';
import { runLogger } from '../../utils/runLogger.js';
import type { ToolPermissionReason } from './checker-reasons.js';
import { isManagedAsk, type ToolPermissionResult } from './rule-precedence.js';
import { stringField } from './content-checkers.js';

// 【補足】このファイルの役割: checkers/read-checker.ts・glob-checker.ts・grep-checker.ts は
// checkReadToolInput() を、write-checker.ts・edit-checker.ts・notebook-edit-checker.ts は
// checkWriteToolInput() を使う。logCheckedPaths() はこれら 6 ツールの判定根拠をログに残す補助。
// 実際の許可判定（ワークスペース内か、危険なパスか等）は filesystem.ts の
// checkReadPermissionForPath / checkWritePermissionForPath が行う。

/**
 * Evidence line for the six file tools: the raw path fields the model sent,
 * the cwd they are judged against, and the symlink-resolved path set the
 * pipeline actually checks. Pairs with the `[permission-check]` verdict line
 * emitted by withCheckLog; read together they expose path-resolution drift.
 *
 * 日本語
 * 6 つのファイルツール用の根拠ログ行: モデルが送ってきた生のパスフィールド、判定の基準となる cwd、
 * パイプラインが実際にチェックする（シンボリックリンク解決済みの）パス集合を出力する。
 * withCheckLog が出す `[permission-check]` の判定行と対になり、両方を読むとパス解決のずれが分かる。
 *
 * 【補足】rawFields=ログに出す入力フィールド名、resolveField=解決対象のパスを取るフィールド名、
 * resolvedPath=呼び出し側で既に決めたパス（あれば resolveField より優先）。
 */
export function logCheckedPaths(
  toolName: string,
  input: Record<string, unknown>,
  ctx: ToolCheckContext<ToolPermissionReason>,
  rawFields: readonly string[],
  resolveField?: string,
  resolvedPath?: string,
): void {
  const raw: Record<string, unknown> = {};
  for (const field of rawFields) {
    const value = stringField(input, field);
    if (value !== undefined) {
      raw[field] = value;
    }
  }
  const pathToResolve =
    resolvedPath ??
    (resolveField ? stringField(input, resolveField) : undefined);
  const resolved = pathToResolve
    ? getPathsForPermissionCheck(pathToResolve, ctx.cwd)
    : [];
  runLogger.log(
    `[permission-path] ${toolName} raw=${JSON.stringify(raw)}` +
      ` cwd=${JSON.stringify(ctx.cwd)} resolved=${JSON.stringify(resolved)}`,
  );
}

/** Input shape of the read-only file tools: read_file, glob, ripGrep. （読み取り専用ファイルツールの入力の形） */
// 【補足】`extends Record<string, unknown>` で「列挙以外のキーも持てる」ことを表す。
export interface ReadToolPermissionInput extends Record<string, unknown> {
  file_path?: string;
  path?: string;
  pattern?: string;
}

/** Input shape of the write tools: write_file, edit, notebook_edit. （書き込みツールの入力の形） */
export interface WriteToolPermissionInput extends Record<string, unknown> {
  file_path?: string;
  notebook_path?: string;
}

// 【補足】読み取り型ツールの入力チェック。file_path か path があればそのパスを filesystem.ts で判定する。
// パスがない（検索系で場所未指定）場合は、cwd と追加ディレクトリの全ルートを順に判定し、
// 1 つでも deny なら全体を deny、管理 ask があればそれを返し、それ以外は allow とする。
export function checkReadToolInput(
  input: Record<string, unknown>,
  ctx: ToolCheckContext<ToolPermissionReason>,
): ToolPermissionResult {
  const filePath =
    stringField(input, 'file_path') ?? stringField(input, 'path');
  if (!filePath) {
    // A no-path search covers the working directory plus every trusted
    // directory — the execution layer fans out over exactly those roots —
    // so each root goes through the normal read pipeline: any deny refuses
    // the whole search. Ordinary root asks stay silent; a managed ask must
    // still reach the person.
    // パス指定のない検索は、作業ディレクトリと信頼済みの全ディレクトリが対象になる（実行層は
    // ちょうどそれらのルートに展開して検索する）。そこで各ルートを通常の読み取りパイプラインに通し、
    // どれか 1 つでも deny なら検索全体を拒否する。ルートに対する通常の ask は黙って流すが、
    // 管理ルールの ask は必ず人に届けなければならない。
    // 【補足】`??=` は「左辺が null/undefined のときだけ代入」する演算子。最初の管理 ask だけを保持する。
    let managedAsk: ToolPermissionResult | undefined;
    for (const root of [ctx.cwd, ...ctx.additionalDirectories]) {
      const decision = checkReadPermissionForPath(root, ctx, ctx.cwd);
      if (decision.kind === 'deny') {
        return decision;
      }
      if (isManagedAsk(decision)) managedAsk ??= decision;
    }
    if (managedAsk) return managedAsk;
    return {
      kind: 'allow',
      extra: { decisionPoint: 'fs_read.no_path.allow' },
    };
  }

  return checkReadPermissionForPath(filePath, ctx, ctx.cwd);
}

// 【補足】書き込み型ツールの入力チェック。file_path か notebook_path を filesystem.ts で判定する。
// パスがなければ判定不能なので deny（安全側に倒す）。
export function checkWriteToolInput(
  input: Record<string, unknown>,
  ctx: ToolCheckContext<ToolPermissionReason>,
): ToolPermissionResult {
  const filePath =
    stringField(input, 'file_path') ?? stringField(input, 'notebook_path');
  if (!filePath) {
    // Fail closed: a write with no path to validate cannot be judged, and the
    // old pipeline's fallthrough no longer exists to catch it.
    // 安全側に倒す（fail closed）: 検証するパスのない書き込みは判定できず、それを受け止めていた
    // 旧パイプラインのフォールスルーももう存在しない。
    return {
      kind: 'deny',
      extra: {
        decisionPoint: 'fs_write.no_path.deny',
        denialReason: {
          message: 'No file path was provided, so the write cannot be checked.',
          attribution: { type: 'other', reason: 'write without a path' },
          denialKind: 'permission-rule',
          decisionPoint: 'fs_write.no_path.deny',
        },
      },
    };
  }

  return checkWritePermissionForPath(filePath, ctx, ctx.cwd);
}
