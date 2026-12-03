/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import type { ToolUseContext } from './tool-types.js';
import { READ_FILE_TOOL_NAME } from './tool-names.js';
import type { PermissionContext } from '../permissions/manager/types.js';

// 【補足】このファイルの役割: 「ユーザーに確認ダイアログを出さずに、このファイルを Read
// （ファイル読み取りツール）で読んでよいか」を問い合わせる（probe する）だけの小さなヘルパー。
// 主な呼び出し元は tools/shell-file-state.ts（シェルコマンド実行中に変更された既読ファイルを
// モデルへ通知する前に、そのファイルがモデルにとって読める＝知らせてよいファイルかを確かめる）。
// 権限判定そのものは permissions/manager 側（PermissionManager.check）に委ねている。

/** Probe Read using the active agent's restrictions, without prompting. （実行中エージェントの制限に従って、確認プロンプトを出さずに Read の可否を調べる） */
export async function canReadFileWithoutPrompt(
  config: Config,
  filePath: string,
  context?: ToolUseContext,
): Promise<boolean> {
  // 【補足】サブエージェント実行中なら agentLoopContext があり、そのエージェント固有の権限設定を使う。
  // 無ければメインセッション（Config）の権限マネージャーを使う。`?.` は Java の null チェックを
  // 1 式で書くオプショナルチェーン（context が undefined なら式全体が undefined）。
  const agent = context?.agentLoopContext;
  const permission = agent ? agent.permission : config.permission;
  if (!permission) return false;
  try {
    // 【補足】そのエージェントに Read ツール自体が登録されていなければ、読めない扱い。
    if (agent && !agent.toolRegistry.getTool(READ_FILE_TOOL_NAME)) return false;
    const agentContext = agent?.permissionContext?.();
    const grants = context?.skillPermissionOverlay?.allowedToolPatterns;
    // 【補足】権限判定用のコンテキストを組み立てる。
    // 1. エージェント側のコンテキストをスプレッド（`...`、オブジェクトの浅いコピー）で引き継ぐ
    // 2. scene: 'probe' / canPrompt: false で「問い合わせのみ・ユーザーには聞かない」ことを示す
    // 3. 実行中スキルが許可しているツールパターン（grants）があれば skillRules に追加する
    //    （`...(条件 ? {...} : undefined)` は条件付きでプロパティを足す TS/JS の定番イディオム）
    const permissionContext: PermissionContext = {
      ...agentContext,
      scene: 'probe',
      canPrompt: false,
      ...(grants?.length
        ? {
            skillRules: {
              ...agentContext?.skillRules,
              grants,
            },
          }
        : undefined),
    };
    const result = await permission.check(
      {
        toolName: READ_FILE_TOOL_NAME,
        input: { file_path: filePath },
        toolUseId: 'file-read-state-probe',
        signal: context?.signal,
      },
      permissionContext,
    );
    // 【補足】'allow' 以外（'ask' や 'deny'）はすべて false。'ask' は本来ユーザー確認が必要という意味なので、
    // 確認なしでは読めない扱いになる。例外時も安全側（読めない）に倒す。
    return result.kind === 'allow';
  } catch {
    return false;
  }
}
