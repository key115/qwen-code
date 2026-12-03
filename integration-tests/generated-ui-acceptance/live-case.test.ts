/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: live-case.ts の runLiveCase() と tool-use.ts の toolUse() の単体テスト。
// 実デーモンやブラウザーは起動しない（API キー不要の統合テスト群 test:integration:no-ak で実行される）。
import { describe, expect, it, vi } from 'vitest';
import {
  SHOW_TOOL,
  startAcceptanceEnv,
  type AcceptanceEnv,
  type ChatMessage,
  type LiveModel,
  type RecordedRequest,
} from './harness.js';
import { runLiveCase } from './live-case.js';
import { renderMarkdown, type CaseResult, type CheckResult } from './report.js';
import { toolUse } from './tool-use.js';

// 【補足】harness.js のうち startAcceptanceEnv だけをモックに差し替え、SHOW_TOOL などの他の export は
// importOriginal() で本物を使う（部分モック）。
vi.mock('./harness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./harness.js')>()),
  startAcceptanceEnv: vi.fn(),
}));

// 【補足】3 ケースのうち 2 番目（checklist）の環境起動を失敗させ、次を確認する:
//   - 失敗したケースの drive は呼ばれず、前後のケースは 1 回ずつだけ実行される（再実行されない）
//   - 失敗は `checklist.harness` の fail チェックとして結果に入り、レポートにも出る
//   - 起動できた環境はそれぞれ 1 回だけ close され、成功時にはスクリーンショットを撮らない
// 1 つのケースの失敗で live 評価全体が止まったり、前の結果が失われたりしないことを保証する。
describe('live case failure isolation', () => {
  it('reports a setup failure and continues without repeating successful cases', async () => {
    const model: LiveModel = {
      label: 'test',
      baseUrl: 'http://127.0.0.1:1',
      apiKey: 'fake-key',
      model: 'fake-model',
    };
    const environments = [0, 1].map(() => ({
      mainRequests: () => [],
      close: vi.fn().mockResolvedValue(undefined),
      screenshot: vi.fn().mockResolvedValue(''),
    }));
    vi.mocked(startAcceptanceEnv)
      .mockResolvedValueOnce(environments[0] as unknown as AcceptanceEnv)
      .mockRejectedValueOnce(new Error('daemon boot timeout'))
      .mockResolvedValueOnce(environments[1] as unknown as AcceptanceEnv);
    const names = ['bill', 'checklist', 'form'];
    const drives = names.map((name) =>
      vi
        .fn<() => Promise<CheckResult[]>>()
        .mockResolvedValue([
          { id: `${name}.check`, covers: name, status: 'pass' },
        ]),
    );
    const results: CaseResult[] = [];
    for (const [index, name] of names.entries()) {
      results.push(await runLiveCase(model, name, 1, drives[index]));
    }

    expect(startAcceptanceEnv).toHaveBeenCalledTimes(3);
    expect(drives.map((drive) => drive.mock.calls.length)).toEqual([1, 0, 1]);
    expect(results.map((result) => result.case)).toEqual(names);
    expect(results[1]).toEqual({
      case: 'checklist',
      model: 'test',
      trial: 1,
      calledTool: false,
      viewErrors: 0,
      secondsToFirstCard: undefined,
      checks: [
        {
          id: 'checklist.harness',
          covers: '—',
          status: 'fail',
          detail: 'daemon boot timeout',
        },
      ],
    });
    const report = renderMarkdown(results);
    expect(report).toContain('| bill.check | bill | pass |');
    expect(report).toContain(
      '| checklist.harness | — | fail | daemon boot timeout |',
    );
    expect(report).toContain('| form.check | form | pass |');
    for (const env of environments) {
      expect(env.close).toHaveBeenCalledTimes(1);
      expect(env.screenshot).not.toHaveBeenCalled();
    }
  });
});

// 【補足】toolUse() の集計を検証する。show はツール呼び出し、toolResult は現行形式のツール結果、
// mcpError は旧形式（MCP エラーにラップされた形）のツール結果を作るヘルパー。
describe('tool use across sessions', () => {
  const show: ChatMessage = {
    role: 'assistant',
    tool_calls: [{ id: 'call_1', function: { name: SHOW_TOOL } }],
  };
  const request = (messages: ChatMessage[]): RecordedRequest => ({
    messages,
    tools: [],
    main: true,
    lastUserText: '',
  });
  const toolResult = (text: string): ChatMessage => ({
    role: 'tool',
    tool_call_id: 'call_1',
    content: [{ type: 'text', text }],
  });
  const mcpError = (text: string): ChatMessage => {
    const content = [{ type: 'text', text }];
    const response = JSON.stringify([
      {
        functionResponse: {
          name: 'generated_ui_show',
          response: { error: { isError: true, content }, content },
        },
      },
    ]);
    return toolResult(
      `MCP tool 'generated_ui_show' reported tool error for function call: {"name":"generated_ui_show","args":{"title":"Handling VIEW_ERROR"}} with response: ${response}`,
    );
  };
  const viewError =
    'VIEW_ERROR: The initial calculation updates "#absent", but no element has that id. Nothing was displayed. Correct the document and call generated_ui_show again with all five fields.';

  // 【補足】同じ VIEW_ERROR が後続リクエストで再送されても 1 回しか数えないこと、
  // ツールを呼んでいない会話では calledTool=false になることを、両方の形式で確認する。
  it.each([toolResult, mcpError])('counts once (%s)', (format) => {
    const rejected = format(viewError);
    expect(
      toolUse([
        request([{ role: 'user', content: 'first session' }, show, rejected]),
        request([
          { role: 'user', content: 'first session' },
          show,
          rejected,
          { role: 'user', content: 'again' },
        ]),
        request([{ role: 'user', content: 'second session' }]),
      ]),
    ).toEqual({ calledTool: true, viewErrors: 1 });
    expect(toolUse([request([{ role: 'user', content: 'no view' }])])).toEqual({
      calledTool: false,
      viewErrors: 0,
    });
  });

  // 【補足】成功した結果のタイトルや要約に「VIEW_ERROR」という文字列が含まれていても誤検出しないこと。
  it('ignores VIEW_ERROR in a successful title and summary', () => {
    const title = 'Recovering from VIEW_ERROR';
    const summary = `Previous result: ${viewError}`;
    const output = `${JSON.stringify({ title, summary })}\n${title}\n${summary}`;
    expect(toolUse([request([show, toolResult(output)])])).toEqual({
      calledTool: true,
      viewErrors: 0,
    });
  });

  // 【補足】旧形式で、引数（title）に VIEW_ERROR を含むが中身は別種のエラー（INVALID_DOCUMENT）の場合は数えないこと。
  it('ignores VIEW_ERROR in the arguments of a different tool error', () => {
    const invalid = mcpError('INVALID_DOCUMENT: Supply a complete view.');
    expect(toolUse([request([show, invalid])])).toEqual({
      calledTool: true,
      viewErrors: 0,
    });
  });
});
