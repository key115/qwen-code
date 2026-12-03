/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  REPEATED_TOOL_CALL_PERMISSION_KIND,
  ToolConfirmationOutcome,
  type SerializableConfirmationDetails,
} from '@qwen-code/core';
import { getCanUseToolPresentation } from './canUseToolPresentation.js';

// 【補足】このファイルの役割: canUseToolPresentation.ts の getCanUseToolPresentation() のテスト。
// ツール実行の許可確認（SDK の canUseTool コールバック）を SDK / headless クライアントに送るとき、
// 「どの選択肢（1 回だけ許可、このセッション中は許可、今後ずっと許可、拒否）を提示するか」を、
// 対話 TUI と同じ確認ポリシー（ui/components/messages/confirmationOptions.ts）から射影（project）して作る。
// TUI 専用の操作（フィードバック入力、エディタを開く等）はリモートのクライアントでは実行できないので除外する。

describe('getCanUseToolPresentation', () => {
  it('retains one-shot choices when rich confirmation details are unavailable', () => {
    // 【補足】確認の詳細情報（details）が無い場合:
    //   - persistable=false（永続化できない状況）なら「1 回許可 / 拒否」の最低限の選択肢を返す
    //   - 既定（persistable=true）なら空オブジェクト＝クライアント側の既定表示に任せる
    expect(getCanUseToolPresentation(undefined, false).options?.map((option) => option.outcome)).toEqual(['proceed_once', 'cancel']);
    expect(getCanUseToolPresentation(undefined)).toEqual({});
  });

  it('projects Bash choices without inventing a session option', () => {
    // 【補足】シェルコマンド（exec）の確認では、TUI 側のポリシーに無い「このセッション中は許可」を
    // 勝手に作らず、1 回許可 / 今後ずっと "npm" を許可 / 拒否 の 3 つだけになることを確認。
    const details: SerializableConfirmationDetails = {
      type: 'exec',
      title: 'Run shell command?',
      command: 'npm test',
      rootCommand: 'npm',
      rootCommands: ['npm'],
      isCompound: false,
    };

    expect(getCanUseToolPresentation(details)).toEqual({
      options: [
        {
          outcome: ToolConfirmationOutcome.ProceedOnce,
          name: 'Allow once',
          allowed: true,
        },
        {
          outcome: ToolConfirmationOutcome.ProceedPersist,
          name: 'Always allow "npm" for future sessions',
          allowed: true,
        },
        {
          outcome: ToolConfirmationOutcome.Cancel,
          name: 'No',
          allowed: false,
        },
      ],
    });
  });

  it('preserves the existing Read session option', () => {
    // 【補足】ファイル読み取り（file_read）では TUI に元々ある「このセッション中は許可」が残ることを確認。
    const details: SerializableConfirmationDetails = {
      type: 'file_read',
      title: 'Read file?',
      filePath: '/workspace/README.md',
      displayPath: 'README.md',
    };

    expect(getCanUseToolPresentation(details).options).toEqual(
      expect.arrayContaining([
        {
          outcome: ToolConfirmationOutcome.ProceedSession,
          name: 'Allow for this session',
          allowed: true,
        },
      ]),
    );
  });

  it('projects DoomLoop semantics and excludes no options', () => {
    // 【補足】DoomLoop = 同じツール呼び出しを何度も繰り返す暴走ループの検知。この場合は
    // permission_kind で「繰り返し検知による確認」だと識別でき、選択肢の文言も
    // 「続行 / この呼び出しは常に続行 / 停止」に変わる。
    const details: SerializableConfirmationDetails = {
      type: REPEATED_TOOL_CALL_PERMISSION_KIND,
      title: 'Repeated tool call detected',
      toolName: 'Bash',
      repeatCount: 5,
      threshold: 5,
      inputPreview: '{"command":"npm test"}',
    };

    expect(getCanUseToolPresentation(details)).toEqual({
      permission_kind: REPEATED_TOOL_CALL_PERMISSION_KIND,
      options: [
        {
          outcome: ToolConfirmationOutcome.ProceedOnce,
          name: 'Continue once',
          allowed: true,
        },
        {
          outcome: ToolConfirmationOutcome.ProceedSession,
          name: 'Always continue this exact call',
          allowed: true,
        },
        {
          outcome: ToolConfirmationOutcome.Cancel,
          name: 'Stop',
          allowed: false,
        },
      ],
    });
  });

  it('returns no synthetic fallback when details are unavailable', () => {
    expect(getCanUseToolPresentation(undefined)).toEqual({});
  });
});
