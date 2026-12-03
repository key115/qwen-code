/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';
import type {
  SpawnParams,
  TransformedSpawnParams,
} from '../utils/Shell.js';
import type { ShellSessionContext } from '../utils/shell/shellProvider.js';
import {
  sanitizeEnvironment,
  getSecureSanitizationConfig,
  type EnvironmentSanitizationConfig,
} from './environmentSanitization.js';
// 【補足】このファイルの役割: シェル系の子プロセスを起動する直前に、渡す環境変数（env）を組み立てて
// 安全化（サニタイズ）する。API キー等の秘密情報が子プロセス（＝モデルが実行するコマンド）へ
// 漏れないようにするのが主目的。
// - buildShellSpawnTransform(): shellExecutionService.ts の executeImpl() が Shell.exec の
//   transformSpawn オプションとして使う（パイプ／ファイルモードの Bash 実行）。
// - prepareShellSpawn(): services/pty/ptySessionService.ts（PTY 端末セッション）からも直接呼ばれる。
// 実際の変数の除去ルールは environmentSanitization.ts にある。
/** Product-owned transforms run around the host's final environment sanitization.
 * Neither callback may mutate process.env. Credentials belong in the final phase.
 *
 * 日本語
 * 製品側（Qwen Code を組み込む製品）が所有する変換処理で、ホストによる最終的な環境変数サニタイズの
 * 前後に実行される。どちらのコールバックも process.env（この Node プロセス自身の環境変数）を
 * 書き換えてはならない。認証情報（credentials）は最終フェーズ（afterSanitization）で入れること。
 * 【補足】afterSanitization で入れた値はサニタイズで消されないため、意図的に子プロセスへ渡したい
 * 認証情報はそこで追加する。beforeSanitization で入れた値はサニタイズ規則の対象になる。
 */
export interface ShellEnvironmentPreparation {
  beforeSanitization?(env: Record<string, string | undefined>): void;
  afterSanitization?(env: Record<string, string | undefined>): void;
}

// 【補足】環境変数準備に必要な設定。ShellExecutionConfig（shellExecutionService.ts）の一部と同じ形で、
// TypeScript の構造的型付け（structural typing）により ShellExecutionConfig をそのまま渡せる
// （Java のように implements 宣言しなくても、プロパティが揃っていれば互換になる）。
// environmentPreparation はオブジェクトそのものか、設定を受け取って非同期に返す関数のどちらでもよい。
export interface ShellSpawnPreparationConfig {
  pager?: string;
  sanitizationConfig: EnvironmentSanitizationConfig;
  modelDisplayName?: string;
  modelKey?: string;
  sessionId?: string;
  sessionContext?: ShellSessionContext;
  environmentPreparation?: ShellEnvironmentPreparation | (
    (config: ShellSpawnPreparationConfig) => Promise<ShellEnvironmentPreparation | undefined>
  );
}

/**
 * Builds a sanitized environment for shell-like
 * child process spawns. This is shared by pipe/file Bash execution and PTY
 * terminal sessions so both paths inherit the same safety defaults.
 *
 * 日本語
 * シェル系の子プロセス起動用に、サニタイズ済みの環境変数を組み立てる。パイプ／ファイルモードの
 * Bash 実行と PTY 端末セッションの両方で共有され、どちらの経路も同じ安全な既定値を引き継ぐ。
 *
 * 【補足】処理手順:
 *  1. 親プロセスの GIT_CONFIG_* 変数を集め、サニタイズの許可リストに加える
 *  2. process.env を 1 回目のサニタイズにかける
 *  3. 呼び出し元指定の env と、TERM / PAGER / GIT_PAGER（既定 'cat'＝ページャで止まらないように）、
 *     Windows では UTF-8 ロケールを重ねる
 *  4. GIT_CONFIG_* を元の値で戻す
 *  5. 製品側の beforeSanitization を実行
 *  6. より厳しい設定（getSecureSanitizationConfig）で 2 回目のサニタイズ
 *  7. 製品側の afterSanitization を実行（認証情報の注入はここ）
 *  8. program/args/cwd はそのまま、env だけ差し替えた起動パラメータを返す
 */
export async function prepareShellSpawn(
  params: SpawnParams,
  shellExecutionConfig: ShellSpawnPreparationConfig,
): Promise<TransformedSpawnParams> {
  const gitConfigKeys: string[] = [];
  for (const key in process.env) {
    if (key.startsWith('GIT_CONFIG_')) {
      gitConfigKeys.push(key);
    }
  }

  const sanitizationConfig = {
    ...shellExecutionConfig.sanitizationConfig,
    allowedEnvironmentVariables: [
      ...(shellExecutionConfig.sanitizationConfig
        .allowedEnvironmentVariables || []),
      ...gitConfigKeys,
    ],
  };

  const sanitizedEnv = sanitizeEnvironment(process.env, sanitizationConfig);

  const baseEnv: Record<string, string | undefined> = {
    ...sanitizedEnv,
    ...params.env,
    TERM: 'xterm-256color',
    PAGER: shellExecutionConfig.pager ?? 'cat',
    GIT_PAGER: shellExecutionConfig.pager ?? 'cat',
    ...(os.platform() === 'win32'
      ? { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }
      : {}),
  };

  // Preserve git config env injected by the process manager without overriding
  // the user's prompt or credential-helper environment. Existing helpers such
  // as keychain-backed credential stores need this pass-through to work; the
  // regular shell path closes stdin to avoid prompt hangs.
  //
  // 日本語
  // プロセスマネージャが注入した git 設定用の環境変数（GIT_CONFIG_*）は保持する。ただしユーザーの
  // プロンプトや credential-helper 用の環境変数は上書きしない。キーチェーン連携の認証情報ストアのような
  // 既存のヘルパーが動くにはこの受け渡しが必要。通常のシェル経路では stdin を閉じているので、
  // 入力待ちプロンプトでハングすることはない。
  for (const key of gitConfigKeys) {
    baseEnv[key] = process.env[key];
  }

  const preparation = typeof shellExecutionConfig.environmentPreparation === 'function'
    ? await shellExecutionConfig.environmentPreparation(shellExecutionConfig)
    : shellExecutionConfig.environmentPreparation;
  preparation?.beforeSanitization?.(baseEnv);

  const sanitizedFinalEnv = sanitizeEnvironment(
    baseEnv,
    getSecureSanitizationConfig(sanitizationConfig),
  );

  const finalEnv = { ...sanitizedFinalEnv };
  preparation?.afterSanitization?.(finalEnv);

  return {
    program: params.program,
    args: params.args,
    env: finalEnv,
    cwd: params.cwd,
    cleanup: undefined,
  };
}

// 【補足】設定を閉じ込めた（カリー化した）変換関数を返す。Shell.exec はこの関数を起動直前に
// 呼び、SpawnParams を変換済みパラメータに置き換える。
export function buildShellSpawnTransform(
  shellExecutionConfig: ShellSpawnPreparationConfig,
): (params: SpawnParams) => Promise<TransformedSpawnParams> {
  return (params: SpawnParams): Promise<TransformedSpawnParams> =>
    prepareShellSpawn(params, shellExecutionConfig);
}
