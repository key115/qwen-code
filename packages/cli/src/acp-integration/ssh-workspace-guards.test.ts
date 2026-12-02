/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./ssh-workspace-guards.ts の単体テスト。
// SSH ワークスペース（リモートホスト上で動くセッション）では、ローカルのファイルや設定を前提とする操作が
// 正しく動かない・安全でないため、許可リスト方式で使える操作を絞る。その許可・拒否の境界を検証する。
// - isSshSessionCommandAllowed: スラッシュコマンド（nonInteractiveCliCommands.ts から使用）
// - isSshWorkspaceExtMethodAllowed: ACP 拡張メソッド（acpAgent.ts の extMethod 入口で使用）
import { describe, expect, it } from 'vitest';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '@qwen-code/acp-bridge/status';
import { CommandKind } from '../ui/commands/types.js';
import {
  isSshSessionCommandAllowed,
  isSshWorkspaceExtMethodAllowed,
} from './ssh-workspace-guards.js';

describe('SSH workspace guards', () => {
  // 【補足】レビュー済みの組み込みコマンド（例: model）は許可するが、同名でも種類が FILE（ユーザー定義の
  // カスタムコマンド。任意のプロンプトやシェルを実行しうる）なら拒否する。名前だけで判定しないことが重要。
  // また cd・init・diff などローカル環境前提の組み込みコマンドや未知のコマンドは拒否される。
  it('allows reviewed session commands and rejects executable custom commands with the same name', () => {
    expect(
      isSshSessionCommandAllowed({ name: 'model', kind: CommandKind.BUILT_IN }),
    ).toBe(true);
    expect(
      isSshSessionCommandAllowed({ name: 'model', kind: CommandKind.FILE }),
    ).toBe(false);
    for (const name of [
      'cd',
      'clear',
      'status',
      'about',
      'init',
      'diff',
      'directory',
      'workflows',
      'dream',
      'fork',
      'unknown',
    ]) {
      expect(
        isSshSessionCommandAllowed({ name, kind: CommandKind.BUILT_IN }),
      ).toBe(false);
    }
  });

  // 【補足】'qwen/control/workspace/' で始まるワークスペース変更系の拡張メソッドはすべて拒否し、
  // cd・巻き戻し・フォーク・MCP 追加・設定書き込み・スキルインストール等、SSH 先で正しく実行できない操作も拒否する。
  // Object.values で定数表を走査するので、将来ワークスペース系メソッドが追加されても自動で検査対象になる。
  it('blocks every workspace mutation and unsupported session executor', () => {
    for (const method of Object.values(SERVE_CONTROL_EXT_METHODS)) {
      if (method.startsWith('qwen/control/workspace/')) {
        expect(isSshWorkspaceExtMethodAllowed(method)).toBe(false);
      }
    }
    for (const method of [
      SERVE_CONTROL_EXT_METHODS.sessionCd,
      SERVE_CONTROL_EXT_METHODS.sessionRewind,
      SERVE_CONTROL_EXT_METHODS.sessionForkAgent,
      SERVE_CONTROL_EXT_METHODS.sessionSideTask,
      SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd,
      SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction,
      'qwen/settings/setCoreValue',
      'qwen/settings/setMemory',
      'qwen/skills/install',
      'rewindSession',
    ])
      expect(isSshWorkspaceExtMethodAllowed(method)).toBe(false);
  });

  // 【補足】一方で、セッションのクローズ・承認モード・タイトル・履歴取得・権限ルール設定など、
  // ローカル側で完結するセッション管理操作は SSH でも引き続き許可されること。
  it('retains local session ownership, approval, history and cancellation controls', () => {
    for (const method of [
      SERVE_CONTROL_EXT_METHODS.sessionClose,
      SERVE_CONTROL_EXT_METHODS.sessionApprovalMode,
      SERVE_CONTROL_EXT_METHODS.sessionTitle,
      SERVE_CONTROL_EXT_METHODS.sessionParent,
      SERVE_CONTROL_EXT_METHODS.sessionContinue,
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
      SERVE_STATUS_EXT_METHODS.sessionSupportedCommands,
      SERVE_STATUS_EXT_METHODS.channelPing,
      'qwen/settings/getCore',
      'qwen/permissions/setRules',
    ])
      expect(isSshWorkspaceExtMethodAllowed(method)).toBe(true);
  });
});
