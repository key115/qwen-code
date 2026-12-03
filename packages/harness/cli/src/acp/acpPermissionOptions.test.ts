/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { toPermissionOptions } from './acpSupport.js';
import {
  type SerializableConfirmationDetails,
  ToolConfirmationOutcome,
} from '@qwen-code/core';

// 【補足】このファイルの役割: acpSupport.ts の toPermissionOptions() のユニットテスト。
// ツール実行前の確認（confirmation）が必要なとき、acpSessionHost.ts がこの関数で ACP の
// request_permission に載せる「選択肢（PermissionOption）」の一覧を作り、IDE 側のボタンとして表示される。
// optionId は利用者が選んだ結果としてそのまま返ってくる値（ToolConfirmationOutcome）、
// kind は IDE が見た目を決めるための分類（allow_once / allow_always / reject_once など）。
// 【補足】toPermissionOptions は確認種別（details.type）の switch で、未知の種別は `never` 型チェックで
// コンパイルエラー、実行時は例外になる（網羅性チェック）。新しい種別を足したときの扱い漏れを検出する目的もある。
describe('toPermissionOptions', () => {
  // 【補足】file_read（ファイル読み取り確認）で例外にならず、「このセッション中は許可」が含まれること。
  it('handles file_read without throwing (exhaustive switch coverage)', () => {
    const details: SerializableConfirmationDetails = {
      type: 'file_read',
      title: 'Read src/app.ts',
      filePath: '/workspace/src/app.ts',
      displayPath: 'src/app.ts',
    };

    const options = toPermissionOptions(details);

    // Should include session-allow option + basic options (allow once, reject)
    // セッション中の許可に加え、基本の選択肢（今回だけ許可、拒否）も含む。
    const sessionOption = options.find(
      (o) => o.optionId === ToolConfirmationOutcome.ProceedSession,
    );
    expect(sessionOption).toBeDefined();
    // 【補足】`sessionOption!` の `!` は非 null アサーション（直前で定義済みを確認しているので undefined ではないと
    // コンパイラに伝える）。実行時の効果は無い。
    expect(sessionOption!.name).toBe('Allow for this session');
    expect(sessionOption!.kind).toBe('allow_always');
  });

  // 【補足】種別ごとの選択肢の後ろに、共通の基本選択肢（今回だけ許可 ProceedOnce / 拒否 Cancel）が付くこと。
  it('includes basic allow/reject options for file_read', () => {
    const details: SerializableConfirmationDetails = {
      type: 'file_read',
      title: 'Read src/app.ts',
      filePath: '/workspace/src/app.ts',
      displayPath: 'src/app.ts',
    };

    const options = toPermissionOptions(details);

    const allowOnce = options.find(
      (o) => o.optionId === ToolConfirmationOutcome.ProceedOnce,
    );
    const reject = options.find(
      (o) => o.optionId === ToolConfirmationOutcome.Cancel,
    );
    expect(allowOnce).toBeDefined();
    expect(reject).toBeDefined();
  });

  // 【補足】repeated_tool_call は、同じツールを同じ引数で何度も呼ぶ（ループの疑い）ときに出る確認。
  // 選択肢は「許可」「この全く同じ呼び出しは続行し続ける」「拒否」の 3 つだけで、その順序も固定であることを確認する
  // （基本選択肢を後ろに追加せず、専用の配列をそのまま返す分岐）。
  it('includes session exact-call option for repeated_tool_call', () => {
    const details: SerializableConfirmationDetails = {
      type: 'repeated_tool_call',
      title: 'Repeated tool call detected',
      toolName: 'Read',
      repeatCount: 3,
      threshold: 3,
      inputPreview: '{"file_path":"/same.txt"}',
    };

    const options = toPermissionOptions(details);

    expect(options.map((option) => option.optionId)).toEqual([
      ToolConfirmationOutcome.ProceedOnce,
      ToolConfirmationOutcome.ProceedSession,
      ToolConfirmationOutcome.Cancel,
    ]);
    expect(options[0]).toMatchObject({
      name: 'Allow',
      kind: 'allow_once',
    });
    expect(options[1]).toMatchObject({
      name: 'Always continue this exact call',
      kind: 'allow_always',
    });
  });

  // 【補足】workflow（動的ワークフロースクリプトの実行承認）では、「セッション中ずっと許可」「永続的に許可」は
  // 出さず、今回だけ許可／拒否の 2 択に限ることを確認する（【推測】実行のたびにスクリプト内容が変わり得るため、
  // 一度の承認を使い回させない）。
  // `expect.arrayContaining` / `expect.objectContaining` は部分一致のマッチャーで、`.not` で
  // 「どちらの選択肢も含まない」ことを表している。
  it('only offers one-shot allow/reject options for workflow approvals', () => {
    const details: SerializableConfirmationDetails = {
      type: 'workflow',
      title: 'Run a dynamic workflow?',
      workflowName: 'audit',
      source: 'inline',
      script: 'export const meta = { name: "audit", description: "Audit" };',
    };

    const options = toPermissionOptions(details);

    expect(options.map((option) => option.optionId)).toEqual([
      ToolConfirmationOutcome.ProceedOnce,
      ToolConfirmationOutcome.Cancel,
    ]);
    expect(options).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.ProceedSession,
        }),
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.ProceedPersist,
        }),
      ]),
    );
  });
});
