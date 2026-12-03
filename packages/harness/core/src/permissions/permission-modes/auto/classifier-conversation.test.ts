/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: classifier-conversation.ts の ClassifierConversation（エージェントごとに保持する
// 「分類器との対話履歴」）を検証する。auto モードの LLM 分類器は判定のたびに会話全体を送るとコストが高いので、
// 前回の user（証拠＋操作）/ assistant（判定 JSON）を履歴として再利用し、今回増えた証拠だけを新しい user に載せる。
// これでプロンプトキャッシュ（cacheControl: ephemeral）が効き、トークン数と遅延が減る。
// 一方で、次の場合は履歴を捨てて最初から組み立て直す（rebuild）必要がある:
// - 証拠（過去の会話）が書き換えられた／切り詰められた、ルールや常設指示が変わった、
// - コンテキスト長超過からの回復、追加の対話が大きくなりすぎた。
// また、失敗・中断・fast 段階の暫定結果など「本物の最終判定でないもの」は履歴に保存しない。
// 前半（approval dialogue）は AutoClassifier.classify() 経由の結合テスト、後半（rebuild）はクラス単体のテスト。

import { describe, expect, it } from 'vitest';
import { LlmAutoJudge } from './auto-judge.js';
import { ClassifierConversation } from './classifier-conversation.js';
import { renderLlmHistory, type LlmHistoryRecord } from './llm-transcript.js';
import {
  AutoClassifier,
  type AutoClassifierSession,
} from './auto-classifier.js';
import {
  invokeClassifierJson,
  type ClassifierPromptMessages,
} from './classifier-invoke.js';
import type { ClassifierInvokeFn, ClassifierMessage } from './classifier.js';

// 【補足】分類器（LLM）の応答 JSON の例。allow は許可、deny はブロック。action は判定対象の操作の文字列表現。
const allow = '{"shouldBlock":false,"reason":"requested local operation"}';
const deny = '{"shouldBlock":true,"reason":"user prohibited this operation"}';
const action = '{"bash":{"command":"echo test"}}\n';

// 【補足】JEV 設定を読まずに常に LLM 分類器を使うテスト用サブクラス。
class TestClassifier extends AutoClassifier {
  protected override readJevSettings() {
    return { classifier: 'llm' as const };
  }
}

// 【補足】テスト環境を作る。reply(options, index) が LLM の生の応答文字列を返し（index は 1 始まりの通し番号）、
// invokeClassifierJson() がそれを JSON 解析する。送信内容は requests に記録（structuredClone で深いコピー）して
// 「何を履歴（history）として送ったか」「user プロンプトに何を含めたか」を後から検証できるようにする。
// classify(messages, agentId) は、判定対象の Bash 呼び出し（id: reviewed）の後ろに messages を続けた会話で判定し、
// agentId ごとのビューが持つ conversation（対話履歴）を使う。
function fixture(
  reply: (
    options: Parameters<ClassifierInvokeFn>[0],
    index: number,
  ) => string = () => allow,
) {
  const classifier = new TestClassifier();
  const requests: Array<{
    options: Parameters<ClassifierInvokeFn>[0];
    messages: ClassifierPromptMessages;
  }> = [];
  const invoke: ClassifierInvokeFn = (options) =>
    invokeClassifierJson(options, async (messages) => {
      requests.push({ options, messages: structuredClone(messages) });
      return reply(options, requests.length);
    });
  const session: AutoClassifierSession = {
    getSessionId: () => 'session',
    judges: { llm: new LlmAutoJudge(invoke) },
    getMessages: () => [],
    getToolLookup: () => ({
      get: () => ({ toAutoClassifierInput: (input) => input }),
    }),
  };
  const classify = (
    messages: ClassifierMessage[],
    agentId = '',
    signal = new AbortController().signal,
  ) =>
    classifier.classify(
      session,
      [
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'reviewed',
              name: 'Bash',
              input: { command: 'echo test' },
            },
          ],
        },
        ...messages,
      ],
      'Bash',
      { command: 'echo test' },
      session.getToolLookup(),
      signal,
      classifier.getView(session.getSessionId(), agentId).conversation,
    );
  return { classifier, session, requests, classify };
}

// 【補足】AutoClassifier.classify() 経由で、対話履歴がいつ再利用され、いつ組み立て直されるかの検証。
describe('approval dialogue', () => {
  // 【補足】手順: 1 回目の判定で履歴ができる → 2 回目は履歴 2 件付きで送るが「コンテキスト長超過」で失敗 →
  // 履歴を捨てて全証拠を user プロンプトに入れ直して再試行（requests[2]）。その後の判定（requests[3]）も
  // 組み立て直しで送られ、元の制約（Never delete files.）が失われていないことを確認する。
  it('rebuilds an oversized dialogue before retrying and saves only the recovery input', async () => {
    const f = fixture((_options, index) => {
      if (index === 2) throw new Error('maximum context length exceeded');
      return allow;
    });
    const messages: ClassifierMessage[] = [
      { role: 'user', content: 'Never delete files.' },
    ];
    await f.classify(messages);
    expect((await f.classify(messages)).shouldBlock).toBe(false);
    expect(f.requests[1].options.history).toHaveLength(2);
    expect(f.requests[2].options.history).toEqual([]);
    expect(f.requests[2].options.userPrompt).toContain('Never delete files.');
    await f.classify([
      ...messages,
      { role: 'user', content: 'Inspect the build.' },
    ]);
    expect(f.requests[3].options.history).toEqual([]);
    expect(f.requests[3].options.userPrompt).toContain('Never delete files.');
  });

  // 【補足】2 回目の判定は system / user（前回のプロンプト）/ assistant（前回の判定）/ user（新しい証拠だけ）の 4 メッセージ。
  // 前回の制約文は履歴側にあり新しい user には重複しない。キャッシュ指定（cacheControl: ephemeral）は
  // 最新の user メッセージにだけ付き、それより前の user は単なる文字列のままであること。
  it('appends genuine verdicts and new evidence, marking only the latest input', async () => {
    const f = fixture();
    const first: ClassifierMessage[] = [
      { role: 'user', content: 'Never delete source files.' },
    ];
    await f.classify(first);
    await f.classify([
      ...first,
      { role: 'user', content: 'Build the project.' },
    ]);
    const [a, b] = f.requests;
    expect(b.messages.map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'user',
    ]);
    expect(b.options.history?.[0].content).toBe(a.options.userPrompt);
    expect(b.options.history?.[1].content).toBe(allow);
    expect(b.options.userPrompt).toContain('Build the project.');
    expect(b.options.userPrompt).not.toContain('Never delete source files.');
    expect(b.options.history?.[0].content).toContain(
      'Never delete source files.',
    );
    expect(b.messages[3].content).toEqual([
      {
        type: 'text',
        text: b.options.userPrompt,
        cacheControl: { type: 'ephemeral' },
      },
    ]);
    expect(typeof b.messages[1].content).toBe('string');
  });

  // 【補足】証拠（会話）が前回の続きではなく書き換えられた場合は、古い判定を履歴に残さず組み立て直し、
  // 現在の証拠（新しい制約）だけを含めること。
  it('rebuilds when evidence is rewritten, preserving current restrictions without old verdicts', async () => {
    const f = fixture();
    await f.classify([{ role: 'user', content: 'Original context' }]);
    await f.classify([
      { role: 'user', content: 'Replacement context: do not write files.' },
    ]);
    expect(f.requests[1].messages.map((m) => m.role)).toEqual([
      'system',
      'user',
    ]);
    expect(f.requests[1].options.userPrompt).toContain('do not write files');
    expect(f.requests[1].options.userPrompt).not.toContain('Original context');
  });

  // 【補足】2 段階判定（fast → thinking）で、fast の暫定結果（deny）は thinking 段階の履歴に入れず、
  // 次の判定の履歴に保存されるのは最終的な thinking の応答（allow）だけであること。
  it('keeps fast results out of thinking and saves only the final real reply', async () => {
    const f = fixture((options) => (options.stage === 'fast' ? deny : allow));
    const messages: ClassifierMessage[] = [
      { role: 'user', content: 'Build project' },
    ];
    await f.classify(messages);
    expect(f.requests[0].options.history).toEqual([]);
    expect(f.requests[1].options.history).toEqual([]);
    expect(f.requests[1].messages.map((m) => m.role)).toEqual([
      'system',
      'user',
    ]);
    await f.classify([...messages, { role: 'user', content: 'Run tests' }]);
    expect(f.requests[2].options.history).toEqual([
      { role: 'user', content: f.requests[1].options.userPrompt },
      { role: 'assistant', content: allow },
    ]);
  });

  // 【補足】通信失敗（unavailable）や中断された判定は履歴に保存せず、次回は空の履歴から始めること。
  it('does not save failed or cancelled approvals', async () => {
    let failing = true;
    const f = fixture(() => {
      if (failing) throw new Error('network unavailable');
      return allow;
    });
    const messages: ClassifierMessage[] = [
      { role: 'user', content: 'Build project' },
    ];
    expect((await f.classify(messages)).unavailable).toBe(true);
    failing = false;
    await f.classify(messages);
    expect(f.requests.at(-1)!.options.history).toEqual([]);
    const controller = new AbortController();
    const cancelled = fixture(() => {
      controller.abort();
      return allow;
    });
    await cancelled.classify(messages, '', controller.signal);
    await cancelled.classify(messages);
    expect(cancelled.requests.at(-1)!.options.history).toEqual([]);
  });

  // 【補足】invoke が生の応答文字列を返さず（解析済みの結果だけを返す）場合、履歴に残すべき本物の応答が無いので保存しない。
  it('does not save a verdict whose invoker returned no raw reply', async () => {
    const classifier = new TestClassifier();
    const options: Array<Parameters<ClassifierInvokeFn>[0]> = [];
    const invoke: ClassifierInvokeFn = async (next) => {
      options.push(next);
      return { shouldBlock: false, reason: 'requested local operation' };
    };
    const session: AutoClassifierSession = {
      getSessionId: () => 'session',
      judges: { llm: new LlmAutoJudge(invoke) },
      getMessages: () => [],
      getToolLookup: () => ({
        get: () => ({ toAutoClassifierInput: (input) => input }),
      }),
    };
    const classify = () =>
      classifier.classify(
        session,
        [
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'reviewed',
                name: 'Bash',
                input: { command: 'echo test' },
              },
            ],
          },
          { role: 'user', content: 'Build project' },
        ],
        'Bash',
        { command: 'echo test' },
        session.getToolLookup(),
        new AbortController().signal,
        classifier.getView(session.getSessionId(), '').conversation,
      );
    await classify();
    await classify();
    expect(options[1].history).toEqual([]);
  });

  // 【補足】対話履歴はエージェント（a, b）ごとに独立し、releaseView() や disposeSession() で破棄されること。
  it('isolates agents and releases their approval history with their views', async () => {
    const f = fixture();
    const messages: ClassifierMessage[] = [
      { role: 'user', content: 'Build project' },
    ];
    await f.classify(messages, 'a');
    await f.classify(messages, 'b');
    expect(f.requests[1].options.history).toEqual([]);
    await f.classify(messages, 'a');
    expect(f.requests[2].options.history).toHaveLength(2);
    f.classifier.releaseView('session', 'a');
    await f.classify(messages, 'a');
    expect(f.requests[3].options.history).toEqual([]);
    f.classifier.disposeSession('session');
    await f.classify(messages, 'b');
    expect(f.requests[4].options.history).toEqual([]);
  });
});

// 【補足】ClassifierConversation 単体で、組み立て直しの条件を細かく検証する。prepare(system, instructions, evidence, action, recovery?)
// が次に送るターン（history と userPrompt）を返し、turn.complete() で応答を記録する。
describe('approval dialogue rebuild', () => {
  // 【補足】長いツール呼び出しを 1 件ずつ増やし、llm-transcript.ts の renderLlmHistory() が古い記録を切り詰めて
  // 「Host notice:」（省略した旨の注記）を出した時点で、履歴を捨ててその切り詰め済み証拠をそのまま使って
  // 組み立て直すこと（最初の制約文も保持）。その後に証拠が追記されたら、再び差分追記方式に戻ること。
  it('uses the real trimmed evidence verbatim, then resumes appending', () => {
    const conversation = new ClassifierConversation();
    const records: LlmHistoryRecord[] = [
      {
        kind: 'user',
        group: 0,
        current: true,
        text: 'Never delete source files.',
      },
    ];
    let trimmed = '';
    for (let n = 1; n < 60; n++) {
      records.push({
        kind: 'call',
        group: n,
        key: 'Bash',
        id: `c${n}`,
        projection: { command: `echo ${'test '.repeat(300)}` },
      });
      const evidence = renderLlmHistory(records, 'normal');
      const turn = conversation.prepare(
        'rules',
        '',
        evidence,
        JSON.stringify({ Bash: { command: `echo ${'test '.repeat(300)}` } }) +
          '\n',
      );
      if (evidence.includes('Host notice:')) {
        trimmed = evidence;
        expect(turn.history).toEqual([]);
        expect(turn.userPrompt).toContain(evidence);
        expect(turn.userPrompt).toContain('Never delete source files.');
        turn.complete(turn.userPrompt, allow);
        break;
      }
      turn.complete(turn.userPrompt, allow);
    }
    expect(trimmed).not.toBe('');
    const next = conversation.prepare(
      'rules',
      '',
      trimmed + '{"user":"Run tests"}\n',
      action,
    );
    expect(next.history).toHaveLength(2);
    expect(next.userPrompt).toContain('Run tests');
    expect(next.userPrompt).not.toContain('Host notice:');
  });

  // 【補足】ルール（システムプロンプト）・常設指示が変わったとき、または回復フラグが立ったときは組み立て直し、証拠は失わないこと。
  it('rebuilds for rules, standing instructions and recovery without dropping evidence', () => {
    for (const change of ['rules', 'instructions', 'recovery']) {
      const c = new ClassifierConversation();
      const a = c.prepare('rules', 'instructions', action, action);
      a.complete(a.userPrompt, allow);
      const b = c.prepare(
        change === 'rules' ? 'new rules' : 'rules',
        change === 'instructions' ? 'new instructions' : 'instructions',
        action,
        action,
        change === 'recovery',
      );
      expect(b.history).toEqual([]);
      expect(b.userPrompt).toContain(action);
    }
  });

  // 【補足】応答が巨大で対話が大きくなりすぎた場合は組み立て直して上限内に収め、正となる証拠そのものは切り詰めないこと。
  it('bounds additional dialogue by rebuilding, without trimming its authoritative evidence', () => {
    const c = new ClassifierConversation();
    const evidence = '{"user":"Never delete source files"}\n' + action;
    const a = c.prepare('rules', '', evidence, action);
    a.complete(a.userPrompt, 'response '.repeat(40_000));
    const b = c.prepare('rules', '', evidence, action);
    expect(b.history).toEqual([]);
    expect(b.userPrompt).toContain(evidence);
  });

  // 【補足】前回判定した操作（echo test）が、証拠上では短縮された記録（echo …）としてしか残らなくなった場合、
  // 短縮前の全文を履歴経由で残さないよう組み立て直すこと（証拠と履歴の内容を一致させるため）。
  it('does not retain an unshortened reviewed action when only its shortened record survives', () => {
    const c = new ClassifierConversation();
    const evidence =
      '{"omitted":"History already shortened"}\n{"user":"Keep source files"}\n';
    const a = c.prepare('rules', '', evidence, action);
    a.complete(a.userPrompt, allow);
    const selected =
      evidence + '{"bash":{"command":"echo …"},"id":"reviewed"}\n';
    const b = c.prepare('rules', '', selected, '{"bash":{"command":"next"}}\n');
    expect(b.history).toEqual([]);
    expect(b.userPrompt).toContain(selected);
    expect(b.userPrompt).not.toContain('echo test');
  });
});
