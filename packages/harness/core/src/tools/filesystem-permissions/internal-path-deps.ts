// 【補足】このファイルの役割: 権限判定で「エージェント自身の内部ファイル」として特別扱いする
// ディレクトリ群（InternalPathContext: 設定ディレクトリ、一時ディレクトリ、計画ファイル置き場、
// メモリ、タスク出力、アップロード先など）の実際のパスを、cwd とセッション ID から計算する。
// - resolveInternalPaths: ルートディレクトリ群を受け取ってパスを組み立てる純粋なヘルパー
// - qwenInternalPathDeps: 環境変数（QWEN_CONFIG_DIR 等）を読んで Qwen Code の既定値で解決する実装
// 主な利用者: permissions/manager/permission-manager.ts、global-checkers.ts、probe-checker.ts、
// permissions/config-checker-deps.ts。結果は internalPaths.ts の判定関数に渡される。
// 依存を InternalPathDeps インターフェース越しに注入するのは、テストや別製品で差し替えられるようにするため。
import { getTaskOutputBaseDir } from '../../utils/task/diskOutput.js';
import { realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveConfigDirectoryNames } from '../../config/configDirectory.js';
import { getConfigHomeDirOverride } from '../../utils/paths.js';
import { sanitizePath } from '../../utils/sanitizePath.js';
import type { InternalPathContext } from '../../permissions/manager/decision/types/tool-check.js';

export type { InternalPathContext } from '../../permissions/manager/decision/types/tool-check.js';

// 【補足】`export type { ... } from` は型だけを再エクスポートする構文（実行時には何も残らない）。

// 【補足】解決の入力: 作業ディレクトリとセッション ID（セッション固有のディレクトリ計算に使う）。
export interface InternalPathResolveContext {
  readonly cwd: string;
  readonly sessionId?: string;
}

export interface InternalPathDeps {
  readonly resolve: (
    context: InternalPathResolveContext,
  ) => InternalPathContext;
}

// 【補足】製品ごとに異なる「根っこ」の情報（ユーザー設定ディレクトリ、プロジェクト設定ディレクトリ名など）。
export interface InternalPathRoots {
  readonly userConfigDir: string;
  readonly projectConfigDirName: string;
  readonly mcpOutputDirName: string;
  readonly taskOutputDir?: string;
  readonly inboundUploadDir?: string;
}

/** Product adapters resolve environment/configuration before calling this helper. （製品側のアダプターが環境変数や設定を解決してから、このヘルパーを呼ぶ） */
// 【補足】組み立てる主なパス（userConfigDir = ~/.qwen、projectId = cwd をファイル名向けに変換した文字列の場合）:
// - projectConfigDir: <cwd>/.qwen
// - projectStorageDir: ~/.qwen/projects/<projectId>
// - projectTempDir: ~/.qwen/tmp/<projectId>（realProjectTempDir はシンボリックリンク解決後の実パス版）
// - pastedImageDir: 貼り付け画像の保存先（セッション ID がある場合のみ）
// - plansDir: ~/.qwen/plans（プランモードの計画ファイル）
// - autoMemoryDirs / agentMemoryDirs: 自動メモリ・エージェントメモリの保存先
export function resolveInternalPaths(
  { cwd, sessionId }: InternalPathResolveContext,
  roots: InternalPathRoots,
): InternalPathContext {
  const projectId = sanitizePath(cwd);
  const projectConfigDir = join(cwd, roots.projectConfigDirName);
  const projectTempDir = join(roots.userConfigDir, 'tmp', projectId);
  let realProjectTempDir: string | undefined;
  try {
    realProjectTempDir = join(
      realpathSync(roots.userConfigDir),
      'tmp',
      projectId,
    );
  } catch {
    // An unresolved root cannot grant an additional real-path allowance.
    // ルートを実パスに解決できなければ、実パス側の追加許可は与えない（undefined のまま）。
  }
  return {
    projectConfigDir,
    userConfigDir: roots.userConfigDir,
    projectStorageDir: join(roots.userConfigDir, 'projects', projectId),
    projectTempDir,
    realProjectTempDir,
    taskOutputDir: roots.taskOutputDir,
    pastedImageDir: sessionId
      ? join(projectTempDir, 'images', sessionId)
      : undefined,
    inboundUploadDir: roots.inboundUploadDir,
    plansDir: join(roots.userConfigDir, 'plans'),
    autoMemoryDirs: [join(roots.userConfigDir, 'memory')],
    agentMemoryDirs: [
      join(roots.userConfigDir, 'agent-memory'),
      join(projectConfigDir, 'agent-memory'),
      join(projectConfigDir, 'agent-memory-local'),
    ],
    mcpOutputDirName: roots.mcpOutputDirName,
  };
}

/** Shared Core/CLI defaults do not read product branding. （Core/CLI 共通の既定値。製品ブランディング設定は読まない） */
// 【補足】ユーザー設定ディレクトリの決定順:
// 1. getConfigHomeDirOverride()（プログラムから明示的に上書きされた値）
// 2. 環境変数 QWEN_CONFIG_DIR（絶対パスに解決）
// 3. QWEN_CLI_HOME → ホームディレクトリ → OS の一時ディレクトリ の順で見つかった場所 + ディレクトリ名（既定 .qwen）
// `??` は左辺が null/undefined のときだけ右辺、`||` は空文字なども偽として右辺を使う点に注意。
export const qwenInternalPathDeps: InternalPathDeps = {
  resolve(context) {
    const names = resolveConfigDirectoryNames({
      rawValue: process.env['QWEN_CONFIG_DIR_NAME'],
      envName: 'QWEN_CONFIG_DIR_NAME',
      userDefault: '.qwen',
      projectDefault: '.qwen',
    });
    const userConfigDir =
      getConfigHomeDirOverride() ??
      (process.env['QWEN_CONFIG_DIR']
        ? resolve(process.env['QWEN_CONFIG_DIR'])
        : join(
            process.env['QWEN_CLI_HOME'] || homedir() || tmpdir(),
            names.userConfigDirName,
          ));
    return resolveInternalPaths(context, {
      userConfigDir,
      projectConfigDirName: names.projectConfigDirName,
      mcpOutputDirName: 'qwen-mcp-outputs',
      taskOutputDir: context.sessionId
        ? join(
            getTaskOutputBaseDir('qwen-code'),
            sanitizePath(context.cwd),
            context.sessionId,
            'tasks',
          )
        : undefined,
      inboundUploadDir: context.sessionId
        ? join(
            process.env['QWEN_HOME'] || join(homedir(), '.qwen-code'),
            'uploads',
            context.sessionId,
          )
        : undefined,
    });
  },
};


