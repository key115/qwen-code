/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { isDeepStrictEqual } from 'node:util';
import { mergeRuleOverlay } from '../../permissions/manager/decision/config-snapshot.js';
import type { CheckPermissionOptions } from '../../permissions/manager/decision/index.js';
import type { ToolPermissionReason } from '../tool-checkers/checker-reasons.js';
import type { Config } from '../../config/config.js';
import type { ToolUseContext } from '../tool-types.js';
import type { ToolResult } from '../tools.js';
import { ToolErrorType } from '../tool-error.js';
import { withToolLevelRules } from '../tool-checkers/rule-precedence.js';
import {
  checkManagedReadPaths,
  checkReadPermissionForPath,
} from './filesystem.js';

// 【補足】このファイルの役割: Glob / Grep（ripGrep）のような「検索系ツール」の結果に、
// 管理者ポリシー（managed rules: 組織が配布する deny/ask ルール）で保護されたファイルが
// 含まれていないかを確認し、必要ならユーザー承認を求める（または拒否する）。
// 呼び出し元: tools/glob.ts と tools/ripGrep.ts の execute()（検索実行後、結果を返す前）。
// 検索ツール自体は「検索ルートを読む」権限で許可されているが、結果として出てきた個々のパスが
// 管理者ポリシーで読み取り禁止/要確認の場合に、それをすり抜けて内容が漏れないようにするため。

/** One confirmation covers the protected results of this search, never future calls. （1 回の確認はこの検索の保護対象結果だけに有効で、以後の呼び出しには及ばない） */
// 【補足】戻り値: 問題なければ undefined（呼び出し元はそのまま結果を返す）、拒否時はエラーの ToolResult。
// 処理の流れ:
// 1. 結果パスが空、または管理者ルールに deny/ask が 1 つも無ければ即 undefined
// 2. サブエージェント実行中なら、そのエージェントの権限コンテキスト（ルール、モード、追加ディレクトリ、
//    確認ダイアログ可否）から CheckPermissionOptions を組み立てる
// 3. checkManagedReadPaths で事前判定し、管理者ルールに引っかからなければ undefined
// 4. 引っかかったら、パスごとの読み取りチェックを行うチェッカーを作り、通常の権限パイプライン
//    （permission.checkWithChecker: フック、確認ダイアログ等を含む）に通す
// 5. allow かつ入力が改変されていなければ undefined、それ以外はエラー結果を返す
export async function confirmManagedSearchRead(
  paths: readonly string[],
  toolName: string,
  input: Record<string, unknown>,
  ctx: ToolUseContext,
  config: Config,
): Promise<ToolResult | undefined> {
  if (!paths.length) return undefined;
  const owner = ctx.agentLoopContext ?? config;
  const permission = owner.permission;
  const rules = permission?.getManagedRules();
  if (!permission || !rules || (!rules.deny.length && !rules.ask.length))
    return undefined;
  const permissionContext = ctx.agentLoopContext?.permissionContext?.();
  const options: CheckPermissionOptions<ToolPermissionReason> | undefined =
    permissionContext
      ? {
          ...(permissionContext.rules !== undefined
            ? {
                rules: permissionContext.additionalRules
                  ? mergeRuleOverlay(
                      permissionContext.rules,
                      permissionContext.additionalRules,
                    )
                  : permissionContext.rules,
              }
            : { additionalRules: permissionContext.additionalRules }),
          permissionMode: permission.resolveMode(permissionContext.mode),
          ...(permissionContext.canPrompt === false
            ? { askHandler: async () => ({ kind: 'rejected' as const }) }
            : {}),
          additionalDirectories: permissionContext.additionalDirectories
            ? [...permissionContext.additionalDirectories]
            : undefined,
        }
      : undefined;
  const cwd = options?.cwd ?? config.getTargetDir();
  const context = {
    rules: options?.rules ?? permission.getRules(),
    additionalDirectories:
      options?.additionalDirectories ?? permission.getAdditionalDirectories(),
    globalRules: rules,
  };
  const current = checkManagedReadPaths(paths, context, cwd);
  if (!current) return undefined;

  const checker = withToolLevelRules(toolName, {
    check: (_checkedInput, checkedContext) => {
      for (const path of paths) {
        const result = checkReadPermissionForPath(
          path,
          checkedContext,
          checkedContext.cwd,
        );
        if (result.kind === 'deny') return result;
      }
      // 搜索根已授权；这里补上具体结果，且不得跳过新的托管 ask 或本地 deny。
      // 検索ルートはすでに許可済み。ここでは個々の結果について確認を補い、新たな管理者 ask や
      // ローカルの deny をすり抜けてはならない。
      return (
        checkManagedReadPaths(paths, checkedContext, checkedContext.cwd) ?? {
          kind: 'allow',
        }
      );
    },
  });
  // 【補足】権限フック等が入力を書き換えた場合を検知するため、判定前の入力をディープコピーしておく。
  // 検索結果はすでに確定しているので、入力が変わった＝今回の結果は使えないとみなしてエラーにする。
  const originalInput = structuredClone(input);
  const decision = await permission.checkWithChecker(
    {
      toolName,
      input,
      toolUseId: ctx.callId ?? 'search-read-results',
      agentId: ctx.agentId,
      signal: ctx.signal,
    },
    checker,
    {
      ...options,
      cwd,
      // 【補足】ツール実行前フックの判定結果は持ち越さない（このチェックは結果に対する追加確認なので）【推測】。
      preToolUseHookVerdict: undefined,
    },
  );
  if (
    decision.kind === 'allow' &&
    isDeepStrictEqual(decision.input, originalInput)
  )
    return undefined;
  const message =
    decision.denialMessage ??
    decision.reason?.message ??
    'Search results require approval under the current permission policy. Please retry.';
  return {
    llmContent: message,
    returnDisplay: message,
    error: { type: ToolErrorType.PERMISSION_DENIED, message },
  };
}
