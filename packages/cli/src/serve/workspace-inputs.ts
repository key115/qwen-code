/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` の `--workspace` 引数（複数指定可）を検証・正規化し、
// 登録可能なワークスペース数の上限を解決する。
// - resolveWorkspaceInputs: packages/cli/src/serve/run-qwen-serve.ts の起動処理で使用。
// - resolveMaxRegisteredWorkspaces: run-qwen-serve.ts / server.ts / workspace-registration-store.ts で使用。
// - MAX_REGISTERED_WORKSPACES: daemon-status.ts や routes/workspace-management.ts でも参照される。
// 重複指定や入れ子（あるワークスペースが別のワークスペースの配下にある）指定は、
// 起動時にエラーにする（【推測】同じディレクトリをファイル監視やセッション管理が二重に扱わないようにするため）。

import { canonicalizeWorkspace } from '@qwen-code/acp-bridge/workspacePaths';
import { isWithinRoot } from '../config/path-comparison.js';

export const MAX_REGISTERED_WORKSPACES = 256;
export const MAX_CONFIGURED_REGISTERED_WORKSPACES = 256;
export const QWEN_SERVE_MAX_WORKSPACES_ENV = 'QWEN_SERVE_MAX_WORKSPACES';

// 【補足】登録可能なワークスペース数の上限を決める。優先順位は
// 1. 呼び出し側オプション configured（`??` は null/undefined のときだけ右辺を使う演算子）
// 2. 環境変数 QWEN_SERVE_MAX_WORKSPACES（数字のみ許可。それ以外は NaN にして下で弾く）
// 3. 既定値 MAX_REGISTERED_WORKSPACES
// 1〜MAX_CONFIGURED_REGISTERED_WORKSPACES の整数でなければ TypeError を投げ、起動を失敗させる。
export function resolveMaxRegisteredWorkspaces(
  configured: number | undefined,
  env: Readonly<NodeJS.ProcessEnv>,
): number {
  const raw = env[QWEN_SERVE_MAX_WORKSPACES_ENV];
  const value =
    configured ??
    (raw === undefined
      ? MAX_REGISTERED_WORKSPACES
      : /^\d+$/.test(raw.trim())
        ? Number(raw.trim())
        : Number.NaN);
  if (
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_CONFIGURED_REGISTERED_WORKSPACES
  ) {
    // Name the source that actually supplied the value: an embedder who passed
    // a bad option must not be sent grepping for an env var they never set.
    //
    // 日本語
    // 実際に値を与えた入力元をエラーメッセージに書く: 不正なオプションを渡した組み込み利用者
    // （embedder）を、設定してもいない環境変数を探し回らせるようなことがあってはならない。
    const source =
      configured === undefined
        ? `${QWEN_SERVE_MAX_WORKSPACES_ENV}=${JSON.stringify(raw)}`
        : `maxRegisteredWorkspaces option ${String(configured)}`;
    throw new TypeError(
      `Invalid ${source}: must be an integer from 1 to ${MAX_CONFIGURED_REGISTERED_WORKSPACES}.`,
    );
  }
  return value;
}

// 【補足】以下 4 つは `--workspace` 入力の検証エラー用のカスタム例外クラス。
// name を設定しておくと、呼び出し側でクラス名による識別やログでの判別がしやすくなる。
export class DuplicateWorkspaceInputError extends Error {
  constructor(workspace: string) {
    super(
      `Duplicate --workspace value resolves to ${JSON.stringify(workspace)}. ` +
        'Pass distinct --workspace values.',
    );
    this.name = 'DuplicateWorkspaceInputError';
  }
}

export class NestedWorkspaceInputError extends Error {
  constructor(parent: string, child: string) {
    super(
      `Nested --workspace values are not supported yet: ` +
        `${JSON.stringify(child)} is inside ${JSON.stringify(parent)}. ` +
        'Pass non-nested --workspace values.',
    );
    this.name = 'NestedWorkspaceInputError';
  }
}

export class MultipleWorkspaceInputError extends Error {
  constructor() {
    super(
      'Multiple --workspace values are not supported by this single-workspace caller. ' +
        'Pass one --workspace.',
    );
    this.name = 'MultipleWorkspaceInputError';
  }
}

export class MissingWorkspaceInputError extends Error {
  constructor() {
    super('--workspace requires a value.');
    this.name = 'MissingWorkspaceInputError';
  }
}

// 【補足】CLI パーサー（yargs）から来る値を文字列配列に揃える。
// 配列ならそのまま（空配列はエラー）、未指定ならカレントディレクトリ、単一値なら 1 要素配列にする。
function normalizeWorkspaceInputs(workspace: unknown): string[] {
  if (Array.isArray(workspace)) {
    if (workspace.length === 0) {
      throw new MissingWorkspaceInputError();
    }
    return workspace.map((value) => String(value));
  }
  if (workspace === undefined) return [process.cwd()];
  return [String(workspace)];
}

function isNestedWorkspace(parent: string, child: string): boolean {
  return parent !== child && isWithinRoot(child, parent);
}

// 【補足】正規化（canonicalizeWorkspace: 絶対パス化・シンボリックリンク解決など）したパスで
// 重複と入れ子を検査する。正規化自体が例外を投げた場合はここでは判定せず、
// 後続の起動処理側のエラーに任せる（catch して return）。入れ子判定は全ペアの総当たり（O(n^2)）。
function rejectDuplicateOrNestedWorkspaceInputs(
  workspaces: readonly string[],
): void {
  if (workspaces.length <= 1) return;

  let canonicalWorkspaces: string[];
  try {
    canonicalWorkspaces = workspaces.map((workspace) =>
      canonicalizeWorkspace(workspace),
    );
  } catch {
    return;
  }
  const seen = new Set<string>();
  for (const workspace of canonicalWorkspaces) {
    if (seen.has(workspace)) {
      throw new DuplicateWorkspaceInputError(workspace);
    }
    seen.add(workspace);
  }

  for (let i = 0; i < canonicalWorkspaces.length; i++) {
    for (let j = i + 1; j < canonicalWorkspaces.length; j++) {
      const first = canonicalWorkspaces[i]!;
      const second = canonicalWorkspaces[j]!;
      if (isNestedWorkspace(first, second)) {
        throw new NestedWorkspaceInputError(first, second);
      }
      if (isNestedWorkspace(second, first)) {
        throw new NestedWorkspaceInputError(second, first);
      }
    }
  }
}

export function resolveWorkspaceInputs(workspace: unknown): string[] {
  const workspaces = normalizeWorkspaceInputs(workspace);
  rejectDuplicateOrNestedWorkspaceInputs(workspaces);
  return workspaces;
}

// 【補足】ワークスペースを 1 つしか扱えない呼び出し元向け。複数指定なら MultipleWorkspaceInputError。
// `workspaces[0]!` の `!` は非 null アサーション（ここでは配列が必ず 1 件以上あることが保証されている）。
export function resolveSingleWorkspaceInput(workspace: unknown): string {
  const workspaces = resolveWorkspaceInputs(workspace);
  if (workspaces.length > 1) {
    throw new MultipleWorkspaceInputError();
  }
  return workspaces[0]!;
}
