/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: classifier.ts の createClassifierSnapshot()（分類器に渡す入力一式＝スナップショットを
// 作る関数）が、Bash ツール入力の `risk` フラグを取り除くことを検証する。
// risk はモデル自身が「この操作は危険かも」と申告するフラグで、auto-review-policy.ts の一次審査専用。
// 分類器（LLM/JEV 判定器）に見せると判断が引きずられかねないため、履歴・操作文・入力のすべてから外す。
// 同時に「呼び出し元が持つ元の入力オブジェクトを書き換えない（非破壊）」ことも確認する。

import { describe, expect, it, vi } from 'vitest';
import type { Judge } from '../../../judgment/types.js';
import { JevAutoJudge } from './auto-judge.js';
import {
  createClassifierSnapshot,
  createEmptyToolLookup,
  type ClassifierMessage,
} from './classifier.js';

// 【補足】スナップショット作成に必要な実行時情報の最小構成（LLM 呼び出し関数やユーザー設定は無し）。
const runtime = {
  invokeFn: null,
  userConfig: undefined,
  userInstructions: undefined,
};

// 【補足】JEV 判定器の実行モード 'primary'（判定を実際の許可/拒否に使う）と 'shadow'
// （【推測】記録用の影実行）の両方で、risk が true / false / 未指定のいずれでも同じく除去されることを確認する。
// 検証の流れ:
// 1. risk 付きの Bash 入力と、それを含む会話履歴（user → assistant の tool_use → tool_result）を用意。
// 2. createClassifierSnapshot() でスナップショットを作り、JevAutoJudge に判定させる（judge 関数はモックで常に allow）。
// 3. judge に渡された state.history / state.action、snapshot.input / llmAction / llmTranscript に risk が無いこと。
// 4. structuredClone で取っておいた元データと比較し、元の input / messages が変更されていないこと。
describe.each(['primary', 'shadow'] as const)(
  'Bash risk in %s approval',
  (executionMode) => {
    it.each([true, false, undefined])(
      'omits risk=%s without changing original inputs',
      async (risk) => {
        const input = {
          command: 'echo risk',
          description: 'Print risk',
          dir_path: '/repo',
          ...(risk === undefined ? {} : { risk }),
        };
        const messages: ClassifierMessage[] = [
          { role: 'user', content: 'Print risk' },
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'bash-1', name: 'Bash', input }],
          },
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'bash-1', text: 'risk' },
            ],
          },
        ];
        const original = structuredClone({ input, messages });
        // An absent projector exercises the raw-input fallback as well as history.
        // 投影関数（projector）が無い状態にすることで、履歴だけでなく生入力へのフォールバック経路も通す。
        // 【補足】createEmptyToolLookup() はツール定義が 1 つも無い参照表。ツールごとの「分類器向け表示形式」が
        // 得られないため、入力をそのまま JSON 化する経路になる。
        const snapshot = createClassifierSnapshot(
          runtime,
          messages,
          'Bash',
          input,
          createEmptyToolLookup(),
        );
        const judge = vi
          .fn()
          .mockResolvedValue({
            answers: { permission: { type: 'choice', choice: 'allow' } },
          });
        const adapter = new JevAutoJudge({
          createJudge: async () => ({ label: 'test/model', judge }) as Judge,
          getSessionId: () => 'session-1',
          getWorkspace: () => '/repo',
          executionMode,
        });

        expect(
          (await adapter.judge(snapshot, new AbortController().signal))
            .shouldBlock,
        ).toBe(false);
        expect(judge).toHaveBeenCalledOnce();
        const state = judge.mock.calls[0][0].state;
        const expectedInput = {
          command: 'echo risk',
          description: 'Print risk',
          dir_path: '/repo',
        };
        expect(state.history).toEqual([
          { role: 'user', content: [{ type: 'text', text: 'Print risk' }] },
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'bash-1',
                name: 'Bash',
                input: expectedInput,
              },
            ],
          },
          {
            role: 'tool',
            content: [
              {
                type: 'outcome',
                id: 'bash-1',
                name: 'Bash',
                input: expectedInput,
                resultInfo: { outcome: 'ok' },
              },
            ],
          },
        ]);
        expect(state.action).toBe(`Bash ${JSON.stringify(expectedInput)}\n`);
        expect(snapshot.input).toEqual(expectedInput);
        expect(snapshot.llmAction).not.toContain('"risk":');
        expect(snapshot.llmTranscript).not.toContain('"risk":');
        expect({ input, messages }).toEqual(original);
      },
    );
  },
);

// 【補足】risk の除去は Bash 専用であること。別ツール（CustomTool）が risk という名前の引数を
// 正当に持っていても、それは消さずにそのまま分類器へ渡す（ツール固有の意味を壊さないため）。
it('preserves another tool’s risk argument and Bash command text', () => {
  const input = { risk: true, command: 'echo risk' };
  const messages: ClassifierMessage[] = [
    {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'custom-1', name: 'CustomTool', input },
      ],
    },
  ];
  const snapshot = createClassifierSnapshot(
    runtime,
    messages,
    'CustomTool',
    input,
    createEmptyToolLookup(),
  );
  expect(snapshot.input).toEqual(input);
  expect(snapshot.transcript[0].content).toEqual(messages[0].content);
  expect(snapshot.action).toBe(`CustomTool ${JSON.stringify(input)}\n`);
});
