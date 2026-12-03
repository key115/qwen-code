/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission checks for the Bash PTY companion tools.
 *
 * Writing to a PTY session is equivalent to executing commands, so it is never
 * the default allow: with no matching rule it leaves a gap-shaped ask that the
 * permission mode resolves (default/acceptEdits prompt, auto classifies,
 * bypassPermissions allows, dontAsk denies), and a tool-level allow rule fills
 * it. Reading output and resizing are observation/viewport only and stay
 * allowed, but keep their own decision points so permission reports can tell
 * them apart.
 *
 * 日本語
 * Bash PTY（疑似端末）の付属ツール群の権限チェック。
 *
 * PTY セッションへの書き込みはコマンド実行と同等なので、既定で allow にはしない。一致するルールが
 * なければ「すき間型」の ask を残し、それを権限モードが処理する（default/acceptEdits は確認を出し、
 * auto は分類器で判定し、bypassPermissions は許可し、dontAsk は拒否する）。ツールレベルの allow ルールが
 * あればそのすき間を埋める。出力の読み取りとリサイズは観察・表示領域の操作にすぎないので許可のままだが、
 * 権限レポートで区別できるよう決定ポイントはそれぞれ別に持つ。
 */

import { summarizeInputForPermissionMessage } from '../../bash-pty.js';
import {
  alwaysAllowChecker,
  checkToolLevelRules,
  type HostToolChecker,
  type ToolPermissionResult,
} from '../rule-precedence.js';
import {
  BASH_OUTPUT_TOOL_NAME,
  BASH_RESIZE_TOOL_NAME,
} from '../../tool-names.js';

// 【補足】このファイルの役割: 対話的な長時間シェル（PTY セッション）を操作する 3 ツール
// （BashInput=入力送信、BashOutput=出力読み取り、BashResize=端末サイズ変更）のチェッカー。
// checker-registry.ts で登録される。PTY 本体は tools/bash-pty.ts。

/**
 * Gap-shaped ask: nobody objected, the prompt exists only because nobody
 * vouched. Tool-level rules run first; without a matching rule the mode
 * layer resolves the ask. The dialog renders only the message.
 *
 * 日本語
 * すき間型の ask: 誰も反対していないが、誰も保証していないのでプロンプトが出るだけ。
 * ツールレベルのルールを先に評価し、一致がなければモード層がこの ask を処理する。
 * ダイアログにはメッセージだけを表示する。
 *
 * 【補足】メッセージには PID と送信内容の要約（summarizeInputForPermissionMessage）を入れる。
 * submit=true は送信後に Enter を押すことを表す。suggestions で「BashInput を常に許可」を提案する。
 */
export function createBashInputToolChecker(toolName: string): HostToolChecker {
  return {
    check(input: Record<string, unknown>, ctx): ToolPermissionResult {
      const byRule = checkToolLevelRules(toolName, ctx.rulesForTool);
      if (byRule) {
        return byRule;
      }
      const charsValue = input['chars'];
      const chars = typeof charsValue === 'string' ? charsValue : '';
      const submit = input['submit'] === true;
      return {
        kind: 'ask',
        reason: {
          message: `Send input to Bash PTY session (PID ${input['pid']}): ${summarizeInputForPermissionMessage(chars, submit)}`,
          attribution: {
            type: 'other',
            reason: 'BashInput is independently governed by the permission pipeline',
          },
          decisionPoint: 'bash_pty.input.pass',
        },
        extra: { fillableByAllow: true },
        suggestions: [
          {
            type: 'addRules',
            destination: 'localSettings',
            rules: [{ toolName }],
            behavior: 'allow',
          },
        ],
      };
    },
  };
}

// 【補足】出力の読み取り・リサイズは副作用がないため常に allow（ルールで deny は可能）。
export function createBashOutputToolChecker(
  toolName: string = BASH_OUTPUT_TOOL_NAME,
): HostToolChecker {
  return alwaysAllowChecker(toolName, 'bash_pty.output.allow');
}

export function createBashResizeToolChecker(
  toolName: string = BASH_RESIZE_TOOL_NAME,
): HostToolChecker {
  return alwaysAllowChecker(toolName, 'bash_pty.resize.allow');
}
