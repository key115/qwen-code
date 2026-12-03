/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Config } from '../config/config.js';
import {
  cleanSummary,
  createToolUseSummaryMessage,
  generateToolUseSummary,
  type GenerateToolUseSummaryParams,
  TOOL_USE_SUMMARY_SYSTEM_PROMPT,
  truncateJson,
} from './toolUseSummary.js';

// 【補足】このファイルの役割: toolUseSummary.ts の単体テスト。一連のツール呼び出しを
// 「Searched in auth/」のような短いラベルに要約する機能を、次の 4 つの部品ごとに検証する。
// - truncateJson: プロンプトに埋め込むツール入出力を JSON 化しつつ長さ制限する
// - cleanSummary: 高速モデルの出力からラベルだけを取り出し、拒否・エラー文を捨てる
// - createToolUseSummaryMessage: UI/SDK に流す tool_use_summary メッセージを作る
// - generateToolUseSummary: 上記をまとめて高速モデルを呼ぶ本体（LLM はモックで置き換え）
// 本番の呼び出し元は packages/cli/src/ui/hooks/use-llm-stream.ts。要約は付加的な機能なので、
// 失敗時は例外を投げず null を返す（メインの会話を止めない）ことが重要な検証点になっている。

// 【補足】JSON 化 + 長さ制限の検証。巨大なツール出力をそのまま文字列化すると
// メモリと時間を浪費するため、事前の切り詰めが効いているかも確認する。

describe('truncateJson', () => {
  it('returns JSON for short values', () => {
    expect(truncateJson({ foo: 'bar' }, 100)).toBe('{"foo":"bar"}');
    expect(truncateJson('hello', 100)).toBe('"hello"');
    expect(truncateJson(42, 100)).toBe('42');
  });

  // 【補足】上限を超えると、末尾の '...' を含めてちょうど maxLength 文字になること。
  it('truncates long values with ellipsis', () => {
    const long = 'x'.repeat(500);
    const result = truncateJson(long, 50);
    expect(result.length).toBe(50);
    expect(result.endsWith('...')).toBe(true);
  });

  // 【補足】JSON.stringify(undefined) は文字列ではなく undefined を返すため、専用の表記になること。
  it('handles undefined', () => {
    expect(truncateJson(undefined, 100)).toBe('[undefined]');
  });

  it('pre-truncates large string leaves before JSON serialization', () => {
    // Ensures we don't allocate the full JSON for a 10MB string just to
    // slice it to maxLength. The result must still be ≤ maxLength.
    // 10MB の文字列を maxLength に切るためだけに JSON 全体を確保しないことを保証する。
    // 結果は依然として maxLength 以下でなければならない。
    const huge = 'x'.repeat(10_000_000);
    const result = truncateJson(huge, 300);
    expect(result.length).toBeLessThanOrEqual(300);
    expect(result.endsWith('...')).toBe(true);
  });

  it('pre-truncates large string fields inside objects', () => {
    // A 10MB string field must not be fully serialized before the outer cap
    // (10MB+ of JSON only to slice it): each string leaf is sliced to maxLength
    // first, so the serializer never sees the full payload.
    // オブジェクト内の 10MB の文字列フィールドも、外側の上限で切る前に丸ごと直列化されては
    // ならない（切り捨てるためだけに 10MB 超の JSON を作ることになる）。各文字列の葉（leaf）を
    // 先に maxLength まで切るので、シリアライザーが全データを見ることはない。
    const obj = { content: 'y'.repeat(10_000_000) };
    const result = truncateJson(obj, 300);
    expect(result.length).toBeLessThanOrEqual(300);
    // Fewer `y`s than maxLength (JSON quoting and the field name eat some of
    // the budget) confirms the input never reached its full 10MB form.
    // `y` の数が maxLength より少ない（JSON の引用符とフィールド名が予算の一部を使う）ことで、
    // 入力が 10MB の完全な形のまま処理されなかったことを確認する。
    const yCount = (result.match(/y/g) ?? []).length;
    expect(yCount).toBeLessThan(300);
  });

  // 【補足】自己参照オブジェクトは JSON.stringify が例外を投げるが、それを捕まえて固定文字列を返すこと。
  it('handles circular references gracefully', () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    expect(truncateJson(circular, 100)).toBe('[unable to serialize]');
  });
});

// 【補足】モデル出力の後処理の検証。小さく安価な高速モデルは、引用符・箇条書き記号・
// 「Label:」接頭辞・Markdown 強調などを付けたり、要約を拒否する文を返したりしがちなので、
// それらを取り除く / 空文字にして捨てる（空なら UI にラベルを出さない）ことを確認する。
// 中国語（CJK）の拒否文や全角の括弧も対象になっているのは、Qwen 系モデルが中国語で答える場合があるため。
describe('cleanSummary', () => {
  it('preserves well-formed labels', () => {
    expect(cleanSummary('Searched in auth/')).toBe('Searched in auth/');
    expect(cleanSummary('Fixed NPE in UserService')).toBe(
      'Fixed NPE in UserService',
    );
  });

  it('takes first line only', () => {
    expect(cleanSummary('Created signup endpoint\nSome reasoning')).toBe(
      'Created signup endpoint',
    );
  });

  it('strips surrounding quotes', () => {
    expect(cleanSummary('"Read config.json"')).toBe('Read config.json');
    expect(cleanSummary("'Ran failing tests'")).toBe('Ran failing tests');
    expect(cleanSummary('`Fixed bug`')).toBe('Fixed bug');
  });

  it('strips leading bullet/dash', () => {
    expect(cleanSummary('- Searched auth')).toBe('Searched auth');
    expect(cleanSummary('* Read files')).toBe('Read files');
    expect(cleanSummary('• Fixed NPE')).toBe('Fixed NPE');
  });

  it('strips Label:/Summary: prefixes', () => {
    expect(cleanSummary('Label: Fixed bug')).toBe('Fixed bug');
    expect(cleanSummary('Summary: Ran tests')).toBe('Ran tests');
    expect(cleanSummary('Label:Searched files')).toBe('Searched files');
  });

  // 【補足】エラー文や「できません」系の文をラベルとして表示しないよう、空文字を返すこと。
  it('rejects error messages', () => {
    expect(cleanSummary('API error: 500')).toBe('');
    expect(cleanSummary('Error: something went wrong')).toBe('');
    expect(cleanSummary('I cannot generate a summary')).toBe('');
    expect(cleanSummary("I can't help with that")).toBe('');
    expect(cleanSummary('Unable to determine')).toBe('');
  });

  it('caps length at 100 chars', () => {
    const long = 'x'.repeat(200);
    expect(cleanSummary(long).length).toBe(100);
  });

  it('returns empty for empty/whitespace input', () => {
    expect(cleanSummary('')).toBe('');
    expect(cleanSummary('   ')).toBe('');
    expect(cleanSummary('\n\n')).toBe('');
  });

  it('preserves CJK labels', () => {
    expect(cleanSummary('搜索了 auth 模块')).toBe('搜索了 auth 模块');
  });

  it('strips Unicode curly quotes', () => {
    expect(cleanSummary('“Read config.json”')).toBe('Read config.json');
    expect(cleanSummary('‘Ran tests’')).toBe('Ran tests');
  });

  it('strips CJK corner brackets', () => {
    expect(cleanSummary('「搜索了 auth 模块」')).toBe('搜索了 auth 模块');
    expect(cleanSummary('『Fixed bug』')).toBe('Fixed bug');
  });

  it('strips markdown emphasis markers', () => {
    expect(cleanSummary('**Read 4 files**')).toBe('Read 4 files');
    expect(cleanSummary('_Searched auth_')).toBe('Searched auth');
    expect(cleanSummary('__Fixed NPE__')).toBe('Fixed NPE');
  });

  // 【補足】中国語の拒否文（「要約を生成できません」「申し訳ありませんが…」「確定できません」等）も捨てること。
  it('rejects Chinese refusal responses', () => {
    expect(cleanSummary('我无法生成摘要')).toBe('');
    expect(cleanSummary('我不能回答这个')).toBe('');
    expect(cleanSummary('抱歉，我不能帮助')).toBe('');
    expect(cleanSummary('无法确定')).toBe('');
    expect(cleanSummary('无法完成')).toBe('');
  });

  it('rejects curly-apostrophe English refusals', () => {
    // U+2019 right single quotation mark — models often emit this for
    // typographic apostrophes and the ASCII-only check missed it.
    // U+2019（右シングル引用符）。モデルは活字用のアポストロフィとしてこれをよく出力し、
    // ASCII の ' だけを見るチェックでは見逃していた。
    expect(cleanSummary('I can’t generate that')).toBe('');
  });

  it('rejects additional English refusal patterns', () => {
    expect(cleanSummary('Failed to read files')).toBe('');
    expect(cleanSummary('Sorry, I cannot')).toBe('');
    expect(cleanSummary('Request failed')).toBe('');
  });
});

// 【補足】サマリーメッセージの生成の検証。uuid（36 文字の UUID）と ISO 8601 形式のタイムスタンプが
// 付与され、どのツール呼び出し（precedingToolUseIds）を要約したかを保持していること。
describe('createToolUseSummaryMessage', () => {
  it('creates a message with generated uuid and timestamp', () => {
    const msg = createToolUseSummaryMessage('Fixed bug', ['call-1', 'call-2']);
    expect(msg.type).toBe('tool_use_summary');
    expect(msg.summary).toBe('Fixed bug');
    expect(msg.precedingToolUseIds).toEqual(['call-1', 'call-2']);
    expect(msg.uuid).toMatch(/^[0-9a-f-]{36}$/);
    expect(msg.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('generates distinct uuids', () => {
    const a = createToolUseSummaryMessage('a', []);
    const b = createToolUseSummaryMessage('b', []);
    expect(a.uuid).not.toBe(b.uuid);
  });
});

// 【補足】要約生成の本体の検証。実際の LLM は呼ばず、Config をスタブ化して
// getBaseLlmClient().generateText をモック関数に差し替え、
// 「呼ばない条件」「呼ぶときの引数（モデル名・システムプロンプト・ユーザープロンプト）」
// 「失敗・中断時に null を返すこと」を確認する。
describe('generateToolUseSummary', () => {
  // 【補足】テスト用 Config スタブ。fastModel が undefined なら高速モデル未設定の状態、
  // generateContentFn を省略すると LLM クライアントが無い状態を表す。
  const makeMockConfig = (
    fastModel: string | undefined,
    generateContentFn?: ReturnType<typeof vi.fn>,
  ): Config => {
    const baseLlm = generateContentFn
      ? { generateText: generateContentFn }
      : undefined;
    return {
      getFastModel: () => fastModel,
      // The chat-client check inside generateToolUseSummary is a gating
      // sanity check that runs before any LLM call; only its presence matters.
      // generateToolUseSummary 内のチャットクライアント確認は、LLM 呼び出し前に行う
      // 前提条件チェック（gate）なので、存在するかどうかだけが重要（中身は空でよい）。
      getLlmClient: () => (baseLlm ? {} : undefined),
      getBaseLlmClient: () => baseLlm,
      getModel: () => fastModel ?? 'main-model',
    } as unknown as Config;
  };

  /** A `generateText` mock that resolves with `text`. （`text` を返して解決する `generateText` のモック。） */
  const replying = (text: string) =>
    vi.fn().mockResolvedValue({ text, usage: undefined });

  /**
   * Summarizes with fast model 'qwen-fast' backed by `generateContentFn` (no
   * LLM client when omitted) and one empty Read tool, unless `params` override.
   *
   * 日本語
   * 高速モデル 'qwen-fast'（裏側は `generateContentFn`。省略時は LLM クライアント無し）と、
   * 空の Read ツール 1 件で要約を実行する。`params` を渡せばそれらを上書きできる。
   * 【補足】`...params` のスプレッド構文で、後から書いたプロパティが既定値を上書きする。
   */
  const summarize = (
    generateContentFn?: ReturnType<typeof vi.fn>,
    params: Partial<GenerateToolUseSummaryParams> = {},
  ) =>
    generateToolUseSummary({
      config: makeMockConfig('qwen-fast', generateContentFn),
      tools: [{ name: 'Read', input: {}, output: '' }],
      signal: new AbortController().signal,
      ...params,
    });

  /** The user prompt text of the first model call. （最初のモデル呼び出しに渡されたユーザープロンプト本文。） */
  const promptOf = (generateContentFn: ReturnType<typeof vi.fn>) =>
    generateContentFn.mock.calls[0][0].contents[0].parts[0].text as string;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】以下 3 件は「LLM を呼ぶまでもなく null を返す」早期リターン条件
  // （ツール 0 件・高速モデル未設定・既に中断済み）の確認。
  it('returns null when tools array is empty', async () => {
    expect(await summarize(undefined, { tools: [] })).toBeNull();
  });

  it('returns null when no fast model is configured', async () => {
    const result = await summarize(undefined, {
      config: makeMockConfig(undefined),
      tools: [{ name: 'Read', input: { file: 'a.ts' }, output: '...' }],
    });
    expect(result).toBeNull();
  });

  it('returns null when signal is already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    expect(await summarize(undefined, { signal: ac.signal })).toBeNull();
  });

  // 【補足】正常系。高速モデル名・side-query 用の promptId・システムプロンプトが渡り、
  // ユーザープロンプトにツール名・入力（JSON）・出力と末尾の 'Label:' が含まれること。
  it('calls model with fast model id and system prompt', async () => {
    const generateContentFn = replying('Searched in auth/');
    const result = await summarize(generateContentFn, {
      tools: [
        { name: 'Grep', input: { pattern: 'login' }, output: '3 matches' },
      ],
    });

    expect(result).toBe('Searched in auth/');
    expect(generateContentFn).toHaveBeenCalledTimes(1);

    const options = generateContentFn.mock.calls[0][0];

    expect(options.model).toBe('qwen-fast');
    expect(options.promptId).toBe('side-query:tool-use-summary');
    expect(options.systemInstruction).toBe(TOOL_USE_SUMMARY_SYSTEM_PROMPT);

    const userText = promptOf(generateContentFn);
    expect(userText).toContain('Tool: Grep');
    expect(userText).toContain('"pattern":"login"');
    expect(userText).toContain('3 matches');
    expect(userText).toContain('Label:');
  });

  // 【補足】直前のアシスタント発言を「ユーザーの意図」としてプロンプトに含め、
  // 何のための操作だったかを踏まえたラベルを作れるようにしていること。
  it('includes lastAssistantText as intent prefix', async () => {
    const generateContentFn = replying('Fixed auth bug');
    await summarize(generateContentFn, {
      tools: [{ name: 'Edit', input: {}, output: '' }],
      lastAssistantText:
        'I will now fix the authentication bug in the login flow.',
    });

    const userText = promptOf(generateContentFn);
    expect(userText).toContain(
      "User's intent (from assistant's last message):",
    );
    expect(userText).toContain('fix the authentication bug');
  });

  it('truncates lastAssistantText to 200 chars', async () => {
    const generateContentFn = replying('Done');
    await summarize(generateContentFn, {
      tools: [{ name: 'Edit', input: {}, output: '' }],
      lastAssistantText: 'A'.repeat(500),
    });

    const userText = promptOf(generateContentFn);
    // 200 As + some wrapper text, but no 500 As
    // 200 個の A と前後の文言は含むが、500 個の A は含まない
    expect(userText).toContain('A'.repeat(200));
    expect(userText).not.toContain('A'.repeat(201));
  });

  // 【補足】以下 3 件は失敗系。空応答・API 例外・呼び出し中の中断（AbortSignal）のいずれでも
  // 例外を外に漏らさず null を返すこと（要約は付加機能なのでメイン処理を止めない）。
  it('returns null when model returns empty text', async () => {
    expect(await summarize(replying(''))).toBeNull();
  });

  it('returns null when model call throws', async () => {
    const generateContentFn = vi.fn().mockRejectedValue(new Error('API error'));
    expect(await summarize(generateContentFn)).toBeNull();
  });

  it('returns null when the signal aborts during the call', async () => {
    const ac = new AbortController();
    const generateContentFn = vi.fn().mockImplementation(async () => {
      ac.abort();
      throw new Error('aborted');
    });
    expect(
      await summarize(generateContentFn, { signal: ac.signal }),
    ).toBeNull();
  });

  it('truncates tool input/output to 300 chars', async () => {
    const generateContentFn = replying('Read file');
    await summarize(generateContentFn, {
      tools: [
        {
          name: 'Read',
          input: { content: 'x'.repeat(10000) },
          output: 'y'.repeat(10000),
        },
      ],
    });

    const userText = promptOf(generateContentFn);
    // Each field is capped at 300, so the prompt lacks the full 10K repetition.
    // 各フィールドは 300 文字で打ち切られるので、プロンプトに 1 万文字の繰り返しは含まれない。
    expect(userText).not.toContain('x'.repeat(500));
    expect(userText).not.toContain('y'.repeat(500));
    expect(userText).toContain('...');
  });

  // 【補足】モデル出力が cleanSummary() を通ってから返されること（箇条書き記号と引用符が除去される）。
  it('cleans markdown bullets / quotes from model output', async () => {
    const result = await summarize(replying('- "Searched auth/"'), {
      tools: [{ name: 'Grep', input: {}, output: '' }],
    });
    expect(result).toBe('Searched auth/');
  });
});
