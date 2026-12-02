/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { readSshWorkspace } from '../ssh-workspace-store.js';
import { createSshWorkspaceFileSystemFactory } from '../fs/ssh-workspace-file-system.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import {
  canonicalizeWorkspace,
  createWorkspaceFileSystemFactory,
  type NewFileModePolicy,
  type WorkspaceFileSystemFactory,
} from '../fs/index.js';
import type { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import type { WorkspaceGenerationGuard } from '../workspace-registry.js';
import { isWithinRoot } from '../../config/path-comparison.js';

// 【補足】このファイルの役割: qwen serve でエージェントがファイルを読み書きする際に使う
// 「ワークスペースファイルシステム（WorkspaceFileSystemFactory）」の生成と、その設定値の解決を担う。
//   - parseNewFileModePolicy(): 新規作成ファイルのパーミッション方針を環境変数から読む
//   - createDefaultFsAuditEmit(): 監査イベントの既定（何もしない＋警告ログ）送信関数
//   - resolveBridgeFsFactory(): SSH ワークスペース / 注入済み / ローカル既定のどれを使うか決める
//   - resolveBoundWorkspacesFromIdeEnv(): IDE から渡された複数ワークスペースルートの正規化
// 呼び出し元: packages/cli/src/serve/run-qwen-serve.ts（serverModule 経由で各ランタイム生成時）、
// packages/cli/src/serve/server.ts の createServeApp()（既定のブリッジ配線）。

// 【補足】IDE 連携（VS Code 拡張など）が、開いているワークスペースのルート群を渡す環境変数。
const IDE_WORKSPACE_PATH_ENV_VAR = 'QWEN_CODE_IDE_WORKSPACE_PATH';
const NEW_FILE_MODE_ENV_VAR = 'QWEN_SERVE_NEW_FILE_MODE';

/**
 * Parse `QWEN_SERVE_NEW_FILE_MODE` into the workspace filesystem's
 * new-file mode policy.
 *
 * Accepted values (case-insensitive, surrounding whitespace ignored):
 *   - unset / empty / `owner` / `0600` → `'owner'` — new files are
 *     created owner-only `0600` regardless of the daemon umask (the
 *     default, preserving the long-standing fail-closed posture).
 *   - `system` → `'system'` — new files follow the standard POSIX
 *     `0o666 & ~umask` handling, so agent-created files honor the
 *     daemon process's umask (e.g. a systemd unit's `UMask=0002`)
 *     like any other process on the machine.
 *
 * Any other value is rejected with a stderr warning and falls back to
 * `'owner'` — a typo in a security-relevant knob must never silently
 * widen file visibility. Mode preservation for existing files is
 * unaffected by either policy.
 *
 * 日本語
 * 環境変数 `QWEN_SERVE_NEW_FILE_MODE` を、ワークスペースファイルシステムの
 * 新規ファイルモード方針に変換する。
 *
 * 受け付ける値（大文字小文字を区別せず、前後の空白は無視）:
 *   - 未設定 / 空 / `owner` / `0600` → `'owner'` — デーモンの umask に関係なく、新規ファイルを
 *     所有者のみ読み書き可能な `0600` で作る（既定値。従来からのフェイルクローズドな姿勢を維持）。
 *   - `system` → `'system'` — 標準的な POSIX の `0o666 & ~umask` に従う。エージェントが作る
 *     ファイルも、マシン上の他のプロセスと同様にデーモンプロセスの umask
 *     （例: systemd ユニットの `UMask=0002`）を尊重する。
 *
 * それ以外の値は stderr に警告を出して拒否し、`'owner'` にフォールバックする。
 * セキュリティに関わる設定のタイプミスで、ファイルの可視範囲が黙って広がってはならないため。
 * 既存ファイルのモード保持は、どちらの方針でも影響を受けない。
 */
export function parseNewFileModePolicy(
  env: NodeJS.ProcessEnv = process.env,
): NewFileModePolicy {
  const raw = env[NEW_FILE_MODE_ENV_VAR];
  if (raw === undefined || raw.trim() === '') return 'owner';
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'system') return 'system';
  if (normalized === 'owner' || normalized === '0600') return 'owner';
  writeStderrLine(
    `qwen serve: ignoring invalid ${NEW_FILE_MODE_ENV_VAR}=${raw} ` +
      `(expected 'system' or 'owner'); new files keep the 0600 default`,
  );
  return 'owner';
}

/**
 * Build a no-op fs-audit emitter that logs a warning every
 * `WARN_EVERY` dropped events. The default factory uses this so a
 * regression that silently strips audit events shows up in operator
 * logs instead of disappearing. `runQwenServe` replaces this with a
 * real per-session emit, so legitimate production traffic never hits
 * the warning.
 *
 * 日本語
 * 何もしない（no-op）ファイルシステム監査イベント送信関数を作る。ただし破棄したイベントが
 * `WARN_EVERY` 件たまるごとに警告をログに出す。既定のファクトリーはこれを使うので、監査イベントが
 * 黙って捨てられるような退行（regression）があっても運用ログに現れ、見過ごされない。
 * `runQwenServe` はこれを実際のセッション単位の送信関数に置き換えるため、正当な本番トラフィックで
 * この警告が出ることはない。
 * 【補足】警告は 1 件目と 100 件ごとに出す（ログの洪水を避けるため）。droppedCount は
 * クロージャ内の変数で、返した関数が呼ばれるたびに共有される（Java の匿名クラスが外側の
 * 可変フィールドを持つのに近い）。
 */
export function createDefaultFsAuditEmit(): (event: BridgeEvent) => void {
  const WARN_EVERY = 100;
  let droppedCount = 0;
  return (event: BridgeEvent) => {
    droppedCount += 1;
    if (droppedCount === 1 || droppedCount % WARN_EVERY === 0) {
      const data = event.data as
        | { errorKind?: string; pathHash?: string; intent?: string }
        | undefined;
      const ctx: string[] = [];
      if (data?.errorKind) ctx.push(`errorKind=${data.errorKind}`);
      if (data?.intent) ctx.push(`intent=${data.intent}`);
      if (data?.pathHash) ctx.push(`pathHash=${data.pathHash}`);
      const ctxStr = ctx.length > 0 ? ` (${ctx.join(' ')})` : '';
      writeStderrLine(
        `qwen serve: fs audit emit is the default no-op — ${droppedCount} event(s) dropped so far. ` +
          `Latest type=${event.type}${ctxStr}. ` +
          `Inject deps.fsFactory in createServeApp to wire audit into the EventBus.`,
      );
    }
  };
}

/**
 * Shared `WorkspaceFileSystemFactory` construction used by both
 * `runQwenServe` and `createServeApp`'s default bridge wiring.
 * Centralizes the "use the injected factory if provided, otherwise
 * build one with the given trust + audit-emit posture" logic.
 *
 * Trust is intentionally a **required** parameter — the two call
 * sites have different correct defaults:
 *   - `runQwenServe` defaults to `trusted: true`
 *   - `createServeApp` defaults to `trusted: false` (test-safe)
 *
 * 日本語
 * `runQwenServe` と `createServeApp` の既定ブリッジ配線の両方で使う、共通の
 * `WorkspaceFileSystemFactory` 構築処理。「注入されたファクトリーがあればそれを使い、
 * なければ指定の信頼（trust）と監査送信の設定で作る」というロジックを一箇所にまとめる。
 *
 * 信頼（trust）は意図的に**必須**パラメータにしている — 2 つの呼び出し元で正しい既定値が異なるため:
 *   - `runQwenServe` の既定は `trusted: true`
 *   - `createServeApp` の既定は `trusted: false`（テストで安全な側）
 *
 * 【補足】判定順:
 *   1. 先頭ワークスペースが SSH ワークスペースとして登録済み（readSshWorkspace）なら SSH 用
 *      ファクトリーを作る。SSH は独立した FS 境界が必要なので、複数ワークスペースや注入
 *      ファクトリーとの併用はエラーにする。
 *   2. 注入ファクトリーがあればそれを返す（テストや外部からの差し替え用）。
 *   3. それ以外はローカル FS 用の既定ファクトリーを作る。
 */
export function resolveBridgeFsFactory(input: {
  boundWorkspaces: readonly string[];
  injected?: WorkspaceFileSystemFactory;
  trusted: boolean;
  emit?: (event: BridgeEvent) => void;
  customIgnoreFiles?: string[];
  pathLocks?: PathMutexRegistry;
  // 【補足】`Pick<T, 'k'>` は型 T からプロパティ k だけを抜き出したユーティリティ型。
  // ここでは assertOpen() さえあればよい、という最小限の依存を表す（Java ならインターフェース分離）。
  generationGuard?: Pick<WorkspaceGenerationGuard, 'assertOpen'>;
  /**
   * New-file mode policy for the default factory. Undefined reads
   * `QWEN_SERVE_NEW_FILE_MODE` (default `'owner'` = `0600`).
   * （既定ファクトリー用の新規ファイルモード方針。未指定なら `QWEN_SERVE_NEW_FILE_MODE` を読む
   * （既定は `'owner'` = `0600`）。）
   */
  newFileMode?: NewFileModePolicy;
}): WorkspaceFileSystemFactory {
  const cwd = input.boundWorkspaces[0];
  const connection = cwd ? readSshWorkspace(cwd) : undefined;
  if (connection && cwd) {
    if (input.boundWorkspaces.length !== 1 || input.injected) {
      throw new Error('SSH workspaces require their own filesystem boundary.');
    }
    return createSshWorkspaceFileSystemFactory({
      cwd,
      connection,
      trusted: input.trusted,
      customIgnoreFiles: input.customIgnoreFiles,
      generationGuard: input.generationGuard,
      emit: input.emit ?? createDefaultFsAuditEmit(),
    });
  }
  if (input.injected) return input.injected;
  return createWorkspaceFileSystemFactory({
    boundWorkspaces: input.boundWorkspaces,
    trusted: input.trusted,
    emit: input.emit ?? createDefaultFsAuditEmit(),
    pathLocks: input.pathLocks,
    generationGuard: input.generationGuard,
    newFileMode: input.newFileMode ?? parseNewFileModePolicy(),
    ...(input.customIgnoreFiles !== undefined
      ? { customIgnoreFiles: input.customIgnoreFiles }
      : {}),
  });
}

// 【補足】サーバーが扱うワークスペースルート一覧（boundWorkspaces）を決める。先頭が常にプライマリ。
// 手順:
//   1. プライマリを正規化（canonicalizeWorkspace: 実パス化など）。失敗したらプライマリのみ
//   2. IDE 環境変数のパス群を正規化し、重複を除く（失敗したものはスキップ）
//   3. IDE のパスが 1 つもプライマリと重ならない（親子関係にない）なら、古い（stale）IDE 情報と
//      みなして無視し、プライマリのみを返す
//   4. includeWorkspace フィルターがあれば適用
//   5. dropNestedWorkspacesPreservingPrimary() で入れ子のルートを取り除く
// 呼び出し元: packages/cli/src/serve/run-qwen-serve.ts。
export function resolveBoundWorkspacesFromIdeEnv(
  primaryWorkspace: string,
  ideWorkspacePath = process.env[IDE_WORKSPACE_PATH_ENV_VAR],
  includeWorkspace?: (workspace: string, index: number) => boolean,
): string[] {
  let primary = primaryWorkspace;
  const envCanonicals: string[] = [];
  try {
    primary = canonicalizeWorkspace(primaryWorkspace);
  } catch (err) {
    writeStderrLine(
      `qwen serve: failed to canonicalize IDE workspace paths, using primary only: ${err}`,
    );
    return [primary];
  }
  for (const workspace of parseIdeWorkspacePathEnv(ideWorkspacePath)) {
    try {
      const canonical = canonicalizeWorkspace(workspace);
      if (envCanonicals.includes(canonical)) continue;
      envCanonicals.push(canonical);
    } catch (err) {
      writeStderrLine(
        `qwen serve: skipping IDE workspace root that failed to canonicalize: ${workspace} (${err})`,
      );
    }
  }
  if (
    envCanonicals.length > 0 &&
    !envCanonicals.some(
      (workspace) =>
        isWithinRoot(primary, workspace) || isWithinRoot(workspace, primary),
    )
  ) {
    writeStderrLine(
      'qwen serve: ignoring stale IDE workspace paths that do not overlap ' +
        'the selected workspace',
    );
    return [primary];
  }
  const workspaces = [primary, ...envCanonicals.filter((w) => w !== primary)];
  const filteredWorkspaces =
    includeWorkspace === undefined
      ? workspaces
      : workspaces.filter(includeWorkspace);
  return dropNestedWorkspacesPreservingPrimary(filteredWorkspaces);
}

// 【補足】IDE 環境変数の値をパスの配列にする。2 形式に対応:
//   - JSON 文字列配列（`[` で始まる場合）: 例 `["/a","/b"]`
//   - 旧形式: OS のパス区切り文字（POSIX は `:`、Windows は `;`）で連結した文字列
// どちらも空文字と相対パスは除外する。JSON として不正なら旧形式でパースし直す。
function parseIdeWorkspacePathEnv(value: string | undefined): string[] {
  if (value === undefined || value.length === 0) return [];
  if (value.trimStart().startsWith('[')) {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (
        Array.isArray(parsed) &&
        parsed.every((item) => typeof item === 'string')
      ) {
        return parsed.filter(
          (workspace) => workspace.length > 0 && path.isAbsolute(workspace),
        );
      }
      throw new Error('IDE workspace path JSON must be a string array');
    } catch {
      // Fall through to the legacy delimiter parser below.
      // 下の旧形式（区切り文字）パーサーにフォールスルーする。
    }
  }
  return value
    .split(path.delimiter)
    .filter((workspace) => workspace.length > 0 && path.isAbsolute(workspace));
}

// 【補足】入れ子のワークスペースルートを除去する（親フォルダーが子を既にカバーしているため）。
//   1. 先頭（プライマリ）は必ず残す。他のルートのうちプライマリと同一・親・子の関係にあるものは除く
//   2. 残りの非プライマリ同士で、他のルートの配下にあるものを除く
// 例: プライマリ /w/app、候補 /w、/x、/x/sub → 結果 [/w/app, /x]
// 【補足】isWithinRoot(child, parent) は child が parent 配下（同一含む）かを判定する
// （packages/cli/src/config/path-comparison.ts）。
function dropNestedWorkspacesPreservingPrimary(
  workspaces: readonly string[],
): string[] {
  const primary = workspaces[0];
  if (primary === undefined) return [];
  const withoutPrimaryOverlaps = workspaces.filter(
    (workspace, i) =>
      i === 0 ||
      (workspace !== primary &&
        !isWithinRoot(workspace, primary) &&
        !isWithinRoot(primary, workspace)),
  );
  const filtered = withoutPrimaryOverlaps.filter(
    (workspace, i) =>
      i === 0 ||
      !withoutPrimaryOverlaps.some(
        (other, j) =>
          i !== j &&
          j !== 0 &&
          workspace !== other &&
          isWithinRoot(workspace, other),
      ),
  );
  if (filtered.length < workspaces.length) {
    writeStderrLine(
      'qwen serve: dropping nested IDE workspace roots ' +
        '(parent folders already cover children)',
    );
  }
  return filtered;
}
