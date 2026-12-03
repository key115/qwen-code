/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Content } from '@google/genai';
import type { Config } from '../config/config.js';
import { LlmChat } from '../core/llm-chat.js';
import {
  appendAutoMemorySnapshot,
  getAutoMemorySnapshot,
} from '../memory/request-context.js';
import { wrapUserPromptSubmitContext } from '../utils/transcript-records.js';
import {
  wrapAsyncHookContext,
  ASYNC_HOOK_CONTEXT_OPEN,
} from '../hooks/async-hook-context.js';
import {
  SYSTEM_REMINDER_CLOSE,
  SYSTEM_REMINDER_OPEN,
} from '../core/environmentContext.js';
import {
  normalizeForEchoCompare,
  sanitizeTitle,
  modPromptTitleKey,
  tryGenerateSessionTitle,
} from './sessionTitle.js';
import { content, modelText, userText } from '../test-utils/model-fixtures.js';

// 【補足】このファイルの役割: sessionTitle.ts のテスト。tryGenerateSessionTitle() は、会話履歴から
// 高速モデル（fast model）にセッションの短いタイトルを JSON で生成させる関数で、
// chatRecordingService.ts（自動タイトル付け）と packages/cli/src/ui/commands/renameCommand.ts
// （`/rename --auto`）から呼ばれる。テストの主な観点:
// 1. タイトル生成用プロンプトに「入れてはいけないもの」が混ざらないこと
//    （フックの追加コンテキスト、自動メモリのカタログ、system-reminder、ツール呼び出し/結果、Mod のメッセージ、
//    チャネルの非表示指示など）。テストでは `*_SENTINEL` のような目印文字列を仕込み、
//    プロンプトに含まれないことを `not.toContain` で確認する。
// 2. 失敗時に例外を投げず `{ ok: false, reason }` の判別可能ユニオン（discriminated union）で返すこと。
// 3. モデルがプロンプト内の例文をオウム返しした定型タイトルを拒否すること（#9706）。
// 4. 出力言語の指定（#16793）や、sanitizeTitle / normalizeForEchoCompare の文字列正規化。
// LLM 呼び出しは makeConfig() 内の generateJson モックで置き換え、実 API は叩かない。

// 【補足】makeConfig() の挙動を切り替えるオプション。generateJsonResult は固定値か、
// 呼び出しごとに結果（または reject）を返す関数のどちらでも指定できる。
interface MockOptions {
  fastModel?: string | undefined;
  history?: Content[];
  chat?: LlmChat;
  outputLanguageFilePath?: string;
  generateJsonResult?:
    | Record<string, unknown>
    | ((...args: unknown[]) => Promise<Record<string, unknown>>);
}

// 【補足】tryGenerateSessionTitle() が使う Config のメソッドだけを持つ偽 Config を作る。
// - getFastModel: 高速モデル名（undefined なら 'no_fast_model' で失敗する経路を試せる）
// - getLlmClient: 会話履歴の取得元。`chat` を渡せば本物の LlmChat の履歴、無ければ `history` 配列を返す
// - getBaseLlmClient().generateJson: LLM 呼び出し本体のモック。呼び出し引数（プロンプト・スキーマ・
//   モデル名）は generateJson.mock.calls から検査する
// `as unknown as Config` は必要なメソッドだけの偽物を Config 型として扱うための二段キャスト。
function makeConfig(opts: MockOptions): {
  config: Config;
  generateJson: ReturnType<typeof vi.fn>;
} {
  const generateJson = vi.fn(async (...args: unknown[]) => {
    const r = opts.generateJsonResult;
    if (!r) throw new Error('no generateJsonResult configured');
    return typeof r === 'function' ? r(...args) : r;
  });

  const config = {
    getFastModel: vi.fn(() => opts.fastModel ?? undefined),
    getModel: vi.fn(() => 'qwen-plus'),
    getLlmClient: vi.fn(() => ({
      getHistoryShallow: (curated?: boolean) =>
        opts.chat?.getHistoryShallow(curated) ?? opts.history ?? [],
      getChat: () => ({
        getHistory: () => opts.history ?? [],
      }),
    })),
    getBaseLlmClient: vi.fn(() => ({ generateJson })),
    getOutputLanguageFilePath: vi.fn(() => opts.outputLanguageFilePath),
  } as unknown as Config;

  return { config, generateJson };
}

// 【補足】多くのテストで使う最小の会話（ユーザー 1 件 + モデル 1 件）。履歴が 2 件未満だと
// 'empty_history' で生成前に打ち切られるため、2 件ちょうどにしている。
const DIALOG_HISTORY: Content[] = [
  { role: 'user', parts: [{ text: 'my login button is broken on mobile' }] },
  modelText("Let's look at the button handler and the viewport CSS."),
];

// 【補足】本文を `<system-reminder>` タグで囲むヘルパー。CLI がユーザーメッセージに差し込む
// システム向けの注意書きを再現し、それがタイトル生成の入力から除かれることを確かめるのに使う。
const reminder = (body: string) =>
  `${SYSTEM_REMINDER_OPEN}\n${body}\n${SYSTEM_REMINDER_CLOSE}`;

describe('tryGenerateSessionTitle', () => {
  // 【補足】表示テキストが記録されていない（[undefined]）ため、生の履歴から会話部分を抜き出す
  // フォールバック経路（filterToDialog）になる場合のテスト。ユーザーメッセージに付いた
  // UserPromptSubmit フックの追加コンテキスト（HOOK_SENTINEL）と、自動メモリ（auto memory）の
  // カタログのスナップショット（CATALOG_SENTINEL）がタイトル用プロンプトに入らないこと、
  // そして元の履歴を書き換えていない（structuredClone した original と一致する）ことを確認する。
  // it.each で、現在のカタログが同じ値の場合と空の場合の 2 通りを試す。
  it.each(['CATALOG_SENTINEL', ''])(
    'excludes durable catalog and ACP hook context from fallback title input, catalog=%j',
    async (catalog) => {
      const history: Content[] = [
        content(
          'user',
          { text: 'Diagnose parser failure' },
          { text: wrapUserPromptSubmitContext('HOOK_SENTINEL') },
        ),
      ];
      appendAutoMemorySnapshot(
        history,
        getAutoMemorySnapshot([], 'CATALOG_SENTINEL')!,
      );
      history.push(modelText('The parser needs a fix.'));
      const original = structuredClone(history);
      const chat = new LlmChat(
        { getAutoMemoryContext: () => catalog } as Config,
        {},
        history,
      );
      const { config, generateJson } = makeConfig({
        chat,
        fastModel: 'qwen-turbo',
        generateJsonResult: { title: 'Repair parser regression' },
      });
      // Plain ACP recording has no display payload; its hook is appended later.
      //
      // 日本語
      // 通常の ACP の記録には表示用データがなく、フックの内容は後から追記されます。
      const outcome = await tryGenerateSessionTitle(
        config,
        new AbortController().signal,
        [undefined],
      );
      expect(outcome.ok).toBe(true);
      expect(generateJson).toHaveBeenCalledTimes(1);
      const prompt = JSON.stringify(generateJson.mock.calls[0][0]);
      expect(prompt).toContain('Diagnose parser failure');
      expect(prompt).toContain('The parser needs a fix.');
      expect(prompt).not.toContain('HOOK_SENTINEL');
      expect(prompt).not.toContain('CATALOG_SENTINEL');
      expect(prompt).not.toContain('Current memory catalog');
      expect(chat.getHistoryShallow()).toEqual(original);
    },
  );

  // 【補足】非同期フック（async hook）が後から追記したコンテキストブロックもタイトル入力から除くことを確認する。
  // coOccur=true では、非同期ブロックの後ろに同期フック（UserPromptSubmit）の受領ブロックが続く並びも試す。
  // `$name` は it.each のオブジェクト行のプロパティをテスト名に埋め込む記法。
  it.each([
    { name: 'async trailing', coOccur: false },
    { name: 'async ahead of a trailing sync receipt', coOccur: true },
  ])(
    'excludes the async hook block from fallback title input, $name',
    async ({ coOccur }) => {
      const parts: Array<{ text: string }> = [
        { text: 'Diagnose parser failure' },
        { text: wrapAsyncHookContext('ASYNC_TITLE_SENTINEL') },
      ];
      if (coOccur) {
        parts.push({
          text: wrapUserPromptSubmitContext('SYNC_TITLE_SENTINEL'),
        });
      }
      const history: Content[] = [
        content('user', ...parts),
        modelText('The parser needs a fix.'),
      ];
      const chat = new LlmChat(
        { getAutoMemoryContext: () => '' } as Config,
        {},
        history,
      );
      const { config, generateJson } = makeConfig({
        chat,
        fastModel: 'qwen-turbo',
        generateJsonResult: { title: 'Repair parser regression' },
      });
      // No recorded display text: the title falls back to filterToDialog.
      //
      // 日本語
      // 表示テキストが記録されていないので、タイトル生成には filterToDialog を使います。
      const outcome = await tryGenerateSessionTitle(
        config,
        new AbortController().signal,
        [undefined],
      );
      expect(outcome.ok).toBe(true);
      expect(generateJson).toHaveBeenCalledTimes(1);
      const prompt = JSON.stringify(generateJson.mock.calls[0][0]);
      expect(prompt).toContain('Diagnose parser failure');
      expect(prompt).toContain('The parser needs a fix.');
      expect(prompt).not.toContain('ASYNC_TITLE_SENTINEL');
      expect(prompt).not.toContain(ASYNC_HOOK_CONTEXT_OPEN);
      if (coOccur) {
        expect(prompt).not.toContain('SYNC_TITLE_SENTINEL');
      }
    },
  );

  // 【補足】過去のターンが複数あり、1 ターン目のモデル応答が空（失敗した応答）でも、各ユーザーターンの
  // 境界を正しく保ってフック・古いカタログを除去できることを確認する。抑制（suppression）中は
  // 自動メモリのスナップショットが挿入されない場合がある【推測】ので、`if (snapshot)` で条件付き追加している。
  it('keeps ACP hook boundaries across a failed historical response under suppression', async () => {
    const history: Content[] = [];
    for (const [prompt, answer] of [
      ['First parser request', ''],
      ['Second parser request', 'Fixed parser'],
    ]) {
      history.push(
        content(
          'user',
          { text: prompt },
          { text: wrapUserPromptSubmitContext('HISTORICAL_HOOK') },
        ),
      );
      const snapshot = getAutoMemorySnapshot(history, 'OLD_CATALOG');
      if (snapshot) appendAutoMemorySnapshot(history, snapshot);
      history.push(modelText(answer));
    }
    const chat = new LlmChat(
      { getAutoMemoryContext: () => '' } as Config,
      {},
      history,
    );
    const { config, generateJson } = makeConfig({
      chat,
      fastModel: 'qwen-turbo',
      generateJsonResult: { title: 'Repair parser regression' },
    });
    expect(
      (
        await tryGenerateSessionTitle(config, new AbortController().signal, [
          undefined,
          undefined,
        ])
      ).ok,
    ).toBe(true);
    const prompt = JSON.stringify(generateJson.mock.calls[0][0]);
    expect(prompt).toContain('First parser request');
    expect(prompt).toContain('Second parser request');
    expect(prompt).not.toContain('HISTORICAL_HOOK');
    expect(prompt).not.toContain('OLD_CATALOG');
  });

  // 【補足】表示用投影（display projection = 画面に表示したユーザー入力テキスト）が渡されたら、
  // 生の履歴（RAW_INPUT / RAW_HOOK / RAW_CATALOG / RAW_ANSWER）は一切使わず、投影の文字列だけを
  // 正とすることを確認する。
  it('keeps the recorded display projection authoritative with a durable snapshot', async () => {
    const history = [
      content(
        'user',
        { text: 'RAW_INPUT' },
        { text: wrapUserPromptSubmitContext('RAW_HOOK') },
        getAutoMemorySnapshot([], 'RAW_CATALOG')!,
      ),
      modelText('RAW_ANSWER'),
    ];
    const chat = new LlmChat(
      { getAutoMemoryContext: () => 'RAW_CATALOG' } as Config,
      {},
      history,
    );
    const { config, generateJson } = makeConfig({
      chat,
      fastModel: 'qwen-turbo',
      generateJsonResult: { title: 'Repair parser regression' },
    });
    expect(
      (
        await tryGenerateSessionTitle(config, new AbortController().signal, [
          'Visible parser request',
        ])
      ).ok,
    ).toBe(true);
    const prompt = JSON.stringify(generateJson.mock.calls[0][0]);
    expect(prompt).toContain('Visible parser request');
    expect(prompt).not.toContain('RAW_');
  });

  // 【補足】ユーザー自身がフックのタグに見える文字列をそのまま入力した場合（例: タグの意味を質問した）、
  // それは本物のユーザー入力なので消してはいけない。カタログのスナップショットだけを除去し、
  // ユーザーが書いたタグ付きテキストは残すことを、単一パート/複数パートの両方で確認する。
  it.each([false, true])(
    'preserves user-authored tagged text before snapshot removal, multipart=%s',
    async (multipart) => {
      const parts = [
        { text: wrapUserPromptSubmitContext('USER_AUTHORED_TAG') },
      ];
      if (multipart) parts.push({ text: 'Explain that literal tag' });
      const history: Content[] = [
        content(
          'user',
          ...parts,
          getAutoMemorySnapshot([], 'CATALOG_SENTINEL')!,
        ),
        modelText('This is a literal tag.'),
      ];
      const chat = new LlmChat(
        { getAutoMemoryContext: () => 'CATALOG_SENTINEL' } as Config,
        {},
        history,
      );
      const { config, generateJson } = makeConfig({
        chat,
        fastModel: 'qwen-turbo',
        generateJsonResult: { title: 'Explain literal context tags' },
      });
      expect(
        (await tryGenerateSessionTitle(config, new AbortController().signal))
          .ok,
      ).toBe(true);
      const prompt = JSON.stringify(generateJson.mock.calls[0][0]);
      expect(prompt).toContain('USER_AUTHORED_TAG');
      if (multipart) expect(prompt).toContain('Explain that literal tag');
      expect(prompt).not.toContain('CATALOG_SENTINEL');
    },
  );

  // 【補足】ここから 5 つは失敗理由（SessionTitleFailureReason）ごとの戻り値の確認。
  // 例外を投げずに理由付きで返すので、`/rename --auto` は理由に応じたメッセージを出せる。
  // no_fast_model: 高速モデル未設定ならメインモデルで代用せず、即座に諦める。
  it('returns {ok:false, reason:"no_fast_model"} when fast model is absent', async () => {
    const { config } = makeConfig({
      fastModel: undefined,
      history: DIALOG_HISTORY,
    });
    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
    );
    expect(outcome).toEqual({ ok: false, reason: 'no_fast_model' });
  });

  it('returns {ok:false, reason:"empty_history"} for a fresh session', async () => {
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history: [],
    });
    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
    );
    expect(outcome).toEqual({ ok: false, reason: 'empty_history' });
  });

  it('returns {ok:false, reason:"model_error"} when the LLM throws', async () => {
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history: DIALOG_HISTORY,
      generateJsonResult: () => Promise.reject(new Error('API down')),
    });
    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
    );
    expect(outcome).toEqual({ ok: false, reason: 'model_error' });
  });

  // 【補足】LLM 呼び出し中に AbortController.abort() された場合は、単なる 'model_error' ではなく
  // 'aborted' として区別する（中断シグナル AbortSignal の状態を見て判定する）。
  it('returns {ok:false, reason:"aborted"} when the user cancels', async () => {
    const controller = new AbortController();
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history: DIALOG_HISTORY,
      generateJsonResult: async () => {
        controller.abort();
        throw new Error('aborted');
      },
    });
    const outcome = await tryGenerateSessionTitle(config, controller.signal);
    expect(outcome).toEqual({ ok: false, reason: 'aborted' });
  });

  // 【補足】空白と句読点だけのタイトルは sanitizeTitle で空文字になるので 'empty_result' になる。
  it('returns {ok:false, reason:"empty_result"} when the model returns junk', async () => {
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history: DIALOG_HISTORY,
      generateJsonResult: { title: '   ...  ' },
    });
    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
    );
    expect(outcome).toEqual({ ok: false, reason: 'empty_result' });
  });

  it('returns {ok:true, title, modelUsed} on success', async () => {
    // Not one of the TITLE_SYSTEM_PROMPT "Good examples" — those are
    // rejected as prompt echoes (see the #9706 tests below).
    //
    // 日本語
    // TITLE_SYSTEM_PROMPT の "Good examples" にないタイトルを使います。例にあるタイトルは
    // プロンプトをそのまま返したものとして拒否されます（後続の #9706 のテストを参照）。
    const { config, generateJson } = makeConfig({
      fastModel: 'qwen-turbo',
      history: DIALOG_HISTORY,
      generateJsonResult: { title: 'Debug mobile login breakage' },
    });
    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
    );
    expect(outcome).toEqual({
      ok: true,
      title: 'Debug mobile login breakage',
      modelUsed: 'qwen-turbo',
    });
    // Schema call must use the fast model (not the main model) and the
    // canonical title schema with required:['title'] and maxAttempts:1.
    //
    // 日本語
    // スキーマに従って生成する呼び出しではメインモデルではなく高速モデルを使い、正式な
    // タイトルスキーマで required:['title']、maxAttempts:1 を指定する必要があります。
    expect(generateJson).toHaveBeenCalledOnce();
    const callOpts = generateJson.mock.calls[0][0] as {
      model: string;
      schema: {
        type: string;
        required: string[];
        properties: { title: { type: string } };
      };
      maxAttempts: number;
    };
    expect(callOpts.model).toBe('qwen-turbo');
    expect(callOpts.schema.type).toBe('object');
    expect(callOpts.schema.required).toEqual(['title']);
    expect(callOpts.schema.properties.title.type).toBe('string');
    expect(callOpts.maxAttempts).toBe(1);
  });

  // #9706: when the recent conversation carries little topical signal
  // (boilerplate-heavy channel sessions), the title model takes the cheapest
  // schema-valid answer and parrots a TITLE_SYSTEM_PROMPT "Good example"
  // back verbatim. Such canned titles say nothing about the session, so
  // they must be treated like an empty result and let the caller fall back.
  //
  // 日本語
  // #9706。直近の会話から話題の手掛かりを得にくいとき
  // （定型文が多いチャネルセッションなど）、タイトル生成モデルはスキーマを最も簡単に
  // 満たす答えとして、TITLE_SYSTEM_PROMPT の "Good example" の一つを
  // そのまま繰り返します。そのような定型タイトルはセッション内容を示さないので、
  // 空の結果と同じ扱いにし、呼び出し側が代替手段を使えるようにします。
  it('rejects a verbatim echo of a TITLE_SYSTEM_PROMPT example (#9706)', async () => {
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history: DIALOG_HISTORY,
      generateJsonResult: { title: 'Fix login button on mobile' },
    });
    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
    );
    expect(outcome).toEqual({ ok: false, reason: 'empty_result' });
  });

  it('rejects case/punctuation variants of every prompt example (#9706)', async () => {
    const echoes = [
      // Case variants (incl. the prompt's own "Bad (wrong case)" example).
      //
      // 日本語
      // 大文字と小文字だけが異なる表記（プロンプト自身にある "Bad (wrong case)" の例も含みます）。
      'Fix Login Button On Mobile',
      'fix LOGIN button on mobile',
      // Whitespace / residual punctuation that sanitizeTitle strips down to
      // the bare example.
      //
      // 日本語
      // 余白や残った句読点を sanitizeTitle で取り除くと
      // 元の例の文言だけになるケースです。
      '  Add OAuth authentication flow  ',
      'Debug failing CI pipeline tests.',
      // The CJK example.
      //
      // 日本語
      // 日中韓の文字を含む例。
      '重构用户鉴权中间件',
    ];
    for (const title of echoes) {
      const { config } = makeConfig({
        fastModel: 'qwen-turbo',
        history: DIALOG_HISTORY,
        generateJsonResult: { title },
      });
      const outcome = await tryGenerateSessionTitle(
        config,
        new AbortController().signal,
      );
      expect(outcome, `echo not rejected: ${JSON.stringify(title)}`).toEqual({
        ok: false,
        reason: 'empty_result',
      });
    }
  });

  it('rejects bracket-wrapped echoes of prompt examples (#9706)', async () => {
    // sanitizeTitle keeps ASCII/full-width brackets (legitimate in titles
    // like "(WIP) Fix build"), so the guard itself must see through a
    // bracket wrapper around a canned example.
    //
    // 日本語
    // sanitizeTitle は "(WIP) Fix build" のような正当なタイトル用に、ASCII と全角の
    // 括弧を保持します。そのため例文を括弧で囲んだ場合も、
    // 例文の繰り返しかどうかの判定処理自体で識別する必要があります。
    const wrapped = [
      '(Fix login button on mobile)',
      '[Add OAuth authentication flow]',
      '{Debug failing CI pipeline tests}',
      '（重构用户鉴权中间件）',
      // Wrappers that survive sanitizeTitle with inner punctuation intact —
      // the guard must not depend on an enumerated bracket family.
      //
      // 日本語
      // 内側の句読点を保ったまま sanitizeTitle を通過する囲み記号の例。
      // 判定で特定の括弧の種類を列挙する方法には依存できません。
      '["Fix login button on mobile"]',
      '<Add OAuth authentication flow>',
      '«Debug failing CI pipeline tests»',
    ];
    for (const title of wrapped) {
      const { config } = makeConfig({
        fastModel: 'qwen-turbo',
        history: DIALOG_HISTORY,
        generateJsonResult: { title },
      });
      const outcome = await tryGenerateSessionTitle(
        config,
        new AbortController().signal,
      );
      expect(
        outcome,
        `wrapped echo not rejected: ${JSON.stringify(title)}`,
      ).toEqual({ ok: false, reason: 'empty_result' });
    }
  });

  it('still accepts a genuine title wrapped in brackets (#9706)', async () => {
    // The wrapper strip is comparison-only: a real title that happens to
    // carry brackets must pass through unchanged, not be corrupted or
    // rejected.
    //
    // 日本語
    // 囲み記号を取り除くのは比較時だけです。たまたま括弧を含む本物のタイトルは
    // そのまま通し、内容が壊れたり、
    // 拒否されたりしないようにします。
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history: DIALOG_HISTORY,
      generateJsonResult: { title: '(WIP) Fix build' },
    });
    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
    );
    expect(outcome).toEqual({
      ok: true,
      title: '(WIP) Fix build',
      modelUsed: 'qwen-turbo',
    });
  });

  it('still accepts a topical title that merely resembles an example (#9706)', async () => {
    // The guard must be an exact (normalized) match, not fuzzy: a session
    // genuinely about a login button still gets a real, non-canned title.
    //
    // 日本語
    // 判定は正規化後の完全一致とし、あいまい一致にはしません。実際にログインボタンのことを
    // 扱うセッションなら、話題に沿った定型文以外のタイトルを付けられます。
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history: DIALOG_HISTORY,
      generateJsonResult: { title: 'Fix login button styling' },
    });
    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
    );
    expect(outcome).toEqual({
      ok: true,
      title: 'Fix login button styling',
      modelUsed: 'qwen-turbo',
    });
  });

  // 【補足】ここからは「表示用投影（userDisplayTexts）」の扱い。チャネル（Slack 等の外部連携）セッションでは、
  // 履歴のユーザーメッセージに人が見ていない指示文が含まれることがある。画面に表示した文字列
  // （ここでは '你好'）を渡せば、非表示の指示文はタイトル生成に使われない。
  it('uses the user-facing projection instead of hidden prompt context', async () => {
    const { config, generateJson } = makeConfig({
      fastModel: 'qwen-turbo',
      history: [
        { role: 'user', parts: [{ text: 'hidden channel instructions' }] },
        { role: 'model', parts: [{ text: 'Hello!' }] },
      ],
      generateJsonResult: { title: 'Answer greeting' },
    });

    await tryGenerateSessionTitle(config, new AbortController().signal, [
      '你好',
    ]);

    const call = generateJson.mock.calls[0][0] as {
      contents: Content[];
    };
    const prompt = call.contents[0]?.parts?.[0]?.text;
    expect(prompt).toContain('你好');
    expect(prompt).not.toContain('hidden channel instructions');
  });

  // 【補足】タイトル生成の再試行時、記録済みの全ユーザーターンの表示テキストが使われることを確認する。
  it('projects every recorded user turn when retrying title generation', async () => {
    const { config, generateJson } = makeConfig({
      fastModel: 'qwen-turbo',
      history: [
        { role: 'user', parts: [{ text: 'hidden first instructions' }] },
        { role: 'model', parts: [{ text: 'First reply' }] },
        { role: 'user', parts: [{ text: 'hidden second instructions' }] },
        { role: 'model', parts: [{ text: 'Second reply' }] },
      ],
      generateJsonResult: { title: 'Answer greetings' },
    });

    await tryGenerateSessionTitle(config, new AbortController().signal, [
      '你好',
      '再见',
    ]);

    const call = generateJson.mock.calls[0][0] as { contents: Content[] };
    const prompt = call.contents[0]?.parts?.[0]?.text;
    expect(prompt).toContain('你好');
    expect(prompt).toContain('再见');
    expect(prompt).not.toContain('hidden first instructions');
    expect(prompt).not.toContain('hidden second instructions');
  });

  it('treats an all-empty display projection as intentionally empty', async () => {
    const { config, generateJson } = makeConfig({
      fastModel: 'qwen-turbo',
      history: [
        { role: 'user', parts: [{ text: 'hidden channel instructions' }] },
        { role: 'model', parts: [{ text: 'Hello!' }] },
      ],
      generateJsonResult: { title: 'Should never be used' },
    });

    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
      ['', ''],
    );

    // `''` entries mean "projection recorded, user-authored text empty" —
    // stay in projection mode (`empty_history`) instead of falling back to
    // the raw history, which carries the hidden model context.
    //
    // 日本語
    // `''` は「表示用データは記録したが、ユーザー自身が書いたテキストは空」という値です。
    // この場合も表示用データを使うモード（`empty_history`）を保ち、モデル用の非表示コンテキストを
    // 含んだ生の履歴には戻りません。
    expect(outcome).toEqual({ ok: false, reason: 'empty_history' });
    expect(generateJson).not.toHaveBeenCalled();
  });

  // 【補足】Mod（拡張機能）が自動送信したメッセージ（`<qwen:mod-prompt>` で囲まれた本文）は人が書いたものでは
  // ないので、タイトルの材料にしない。表示テキストが [undefined, null]（null = Mod のターン）なので
  // 投影モードにはならず、履歴からのフォールバック経路になる。その経路でも modPromptKeys に一致する
  // ターン（リマインダーや IDE コンテキストが前置されていても）を除外し、人のプロンプト
  // 'Fix the flaky login test' とモデル応答だけを使うことを確認する。
  it("draws on the conversation when only a Mod's turn is in the projection", async () => {
    const framed =
      '<qwen:mod-prompt mod="lint">\nRun the linter\n</qwen:mod-prompt>';
    // As recorded, and as history holds it: a reminder part ahead, IDE context
    // prepended to the text, the hooks' context after.
    //
    // 日本語
    // 記録された内容を履歴に保持したとおりの順に並べます。前にリマインダーの部分、
    // 本文の先頭に IDE のコンテキスト、後ろにフックのコンテキストがあります。
    const modParts = [
      { text: framed },
      { text: wrapUserPromptSubmitContext('MOD_CONTEXT') },
    ];
    const { config, generateJson } = makeConfig({
      fastModel: 'qwen-turbo',
      history: [
        { role: 'user', parts: [{ text: 'Fix the flaky login test' }] },
        { role: 'model', parts: [{ text: 'Fixed it.' }] },
        {
          role: 'user',
          parts: [
            { text: 'REMINDER' },
            { text: `IDE_CONTEXT\n\n${framed}` },
            modParts[1]!,
          ],
        },
        { role: 'model', parts: [{ text: 'Lint is clean.' }] },
      ],
      generateJsonResult: { title: 'Fix flaky login test' },
    });

    // The person's prompt recorded no display text; the Mod's turn offers
    // nothing and must not switch the title to an empty projection, nor reach
    // it through the conversation.
    //
    // 日本語
    // ユーザーのプロンプトには表示テキストが記録されず、Mod のターンにもタイトルの材料は
    // ありません。Mod のターンを理由に空の表示用データに切り替えたり、
    // 会話履歴を通じてその内容がタイトル生成に渡ったりしてはいけません。
    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
      [undefined, null],
      new Set([modPromptTitleKey(modParts)!]),
    );

    expect(outcome).toMatchObject({ ok: true });
    const call = generateJson.mock.calls[0][0] as { contents: Content[] };
    const prompt = call.contents[0]?.parts?.[0]?.text;
    expect(prompt).toContain('Fix the flaky login test');
    expect(prompt).not.toContain('Run the linter');
    expect(prompt).not.toContain('REMINDER');
    expect(prompt).toContain('Lint is clean.');
  });

  // 【補足】投影モードでは、null（Mod のターン）は単に読み飛ばされ、文字列のターンだけが使われる。
  it("leaves a Mod's turn out of a display projection", async () => {
    const { config, generateJson } = makeConfig({
      fastModel: 'qwen-turbo',
      history: [
        { role: 'user', parts: [{ text: 'hidden instructions' }] },
        { role: 'model', parts: [{ text: 'Hello!' }] },
      ],
      generateJsonResult: { title: 'Answer greeting' },
    });

    await tryGenerateSessionTitle(config, new AbortController().signal, [
      '你好',
      null,
    ]);

    const call = generateJson.mock.calls[0][0] as { contents: Content[] };
    const prompt = call.contents[0]?.parts?.[0]?.text;
    expect(prompt).toContain('你好');
    expect(prompt).not.toContain('hidden instructions');
  });

  // 【補足】履歴には cron（定期実行）などシステムが送ったユーザーターンが挟まることがあり、
  // 投影の件数と履歴のユーザーターン数は一致しない。投影を履歴の位置に対応付けて差し替えるのではなく、
  // 投影の文字列だけを使うので、'internal cron prompt' も 'hidden channel instructions' も混ざらない。
  it('does not align a display projection onto an intervening system turn', async () => {
    const { config, generateJson } = makeConfig({
      fastModel: 'qwen-turbo',
      history: [
        { role: 'user', parts: [{ text: 'hidden channel instructions' }] },
        { role: 'model', parts: [{ text: 'First reply' }] },
        { role: 'user', parts: [{ text: 'internal cron prompt' }] },
        { role: 'model', parts: [{ text: 'Cron reply' }] },
      ],
      generateJsonResult: { title: 'Answer greeting' },
    });

    await tryGenerateSessionTitle(config, new AbortController().signal, [
      'visible channel message',
    ]);

    const call = generateJson.mock.calls[0][0] as { contents: Content[] };
    const prompt = call.contents[0]?.parts?.[0]?.text;
    expect(prompt).toContain('visible channel message');
    expect(prompt).not.toContain('hidden channel instructions');
    expect(prompt).not.toContain('internal cron prompt');
  });

  // 【補足】1 つでも文字列があれば投影モードになり、undefined のターンは（"undefined" という文字列にも
  // ならず）単に省かれる。再開（resume）したチャネルセッションで、古いターンの非表示指示が漏れないことを確認する。
  it('omits unprojected older user turns from resumed channel history', async () => {
    const { config, generateJson } = makeConfig({
      fastModel: 'qwen-turbo',
      history: [
        { role: 'user', parts: [{ text: 'oldest hidden instructions' }] },
        { role: 'model', parts: [{ text: 'Oldest reply' }] },
        { role: 'user', parts: [{ text: 'older hidden instructions' }] },
        { role: 'model', parts: [{ text: 'Older reply' }] },
        { role: 'user', parts: [{ text: 'current hidden instructions' }] },
        { role: 'model', parts: [{ text: 'Current reply' }] },
      ],
      generateJsonResult: { title: 'Answer greeting' },
    });

    // Resumed sessions replay `undefined` for every user turn recorded before
    // display-projection tracking existed; only the newest turn projects.
    //
    // 日本語
    // 再開時、表示用データを追跡する前に記録した各ユーザーターンは `undefined` として再生され、
    // 最新のターンだけに表示用テキストがあります。
    await tryGenerateSessionTitle(config, new AbortController().signal, [
      undefined,
      undefined,
      '当前消息',
    ]);

    const call = generateJson.mock.calls[0][0] as { contents: Content[] };
    const prompt = call.contents[0]?.parts?.[0]?.text;
    expect(prompt).toContain('当前消息');
    expect(prompt).not.toContain('undefined');
    expect(prompt).not.toContain('older hidden instructions');
    expect(prompt).not.toContain('current hidden instructions');
  });

  // 【補足】モデルが `**...**` の Markdown 強調や末尾の句点を付けて返しても、sanitizeTitle で取り除いた
  // 'Fix login button' が採用されることを確認する（toMatchObject は指定したプロパティだけを比較する部分一致）。
  it('sanitizes residual markdown and trailing punctuation from the model result', async () => {
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history: DIALOG_HISTORY,
      generateJsonResult: { title: '**Fix login button.**' },
    });
    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
    );
    expect(outcome).toMatchObject({ ok: true, title: 'Fix login button' });
  });

  it('filters tool-call and tool-result turns from the prompt', async () => {
    // Users' tool invocations can carry 10K-token payloads (file dumps, grep
    // output). Those must never reach the title LLM — both for cost and
    // because they dilute the "what is this session about" signal.
    //
    // 日本語
    // ユーザーによるツール呼び出しにはファイルの全内容や grep の出力など、1 万（10K）トークンの
    // ペイロードが含まれることがあります。コストが増え、セッションの話題を示す情報も
    // 埋もれるため、タイトル生成用 LLM には一切渡しません。
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'scan the auth module' }] },
      {
        role: 'model',
        parts: [
          { text: 'Scanning…' },
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          { functionCall: { name: 'grep', args: { q: 'auth' } } } as any,
        ],
      },
      content('user', {
        functionResponse: {
          name: 'grep',
          response: { output: 'TEN_THOUSAND_TOKENS_OF_FILE_DUMP' },
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any),
      modelText('The middleware stores tokens unsafely.'),
    ];

    // 【補足】このテストは makeConfig を使わず、generateJson に渡された contents（タイトル用プロンプト）を
    // 変数に捕捉する専用のモックを組み立てている。
    let capturedContents: Content[] | null = null;
    const generateJson = vi.fn(async (opts: { contents: Content[] }) => {
      capturedContents = opts.contents;
      return { title: 'Audit auth middleware' };
    });
    const config = {
      getFastModel: vi.fn(() => 'qwen-turbo'),
      getModel: vi.fn(() => 'qwen-plus'),
      getLlmClient: vi.fn(() => ({
        getHistoryShallow: () => history,
        getChat: () => ({
          getHistory: () => history,
        }),
      })),
      getBaseLlmClient: vi.fn(() => ({ generateJson })),
    } as unknown as Config;

    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
    );
    expect(outcome).toMatchObject({ ok: true, title: 'Audit auth middleware' });

    // The tool-response payload must NOT have leaked into the prompt.
    //
    // 日本語
    // ツール応答のペイロードがプロンプトに混入していないことを確認します。
    expect(capturedContents).not.toBeNull();
    const serialized = JSON.stringify(capturedContents);
    expect(serialized).not.toContain('TEN_THOUSAND_TOKENS_OF_FILE_DUMP');
    expect(serialized).toContain('scan the auth module');
    expect(serialized).toContain('middleware stores tokens unsafely');
  });

  // 【補足】ここから 5 つは、ユーザーが書いていないシステム由来のテキストの除去を確認する。
  // - 起動時のコンテキスト（スキル一覧などを system-reminder で包んだ最初のユーザーメッセージ）
  // - 会話途中でユーザーメッセージに別パートとして付いた system-reminder
  // - UserPromptSubmit フックが追加した長いコンテキスト
  // - system-reminder だけでできたメッセージ（MCP ツール追加の通知など）
  // - IDE 連携が本文の後ろに同じテキストパート内で連結した system-reminder
  // これらが残ると、タイトルがユーザーの話題ではなく内部情報（スキル名・ツール名など）に引きずられる。
  it('skips startup context when building the title prompt', async () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: reminder('STARTUP_SKILL_LIST') }] },
      { role: 'user', parts: [{ text: 'fix auto title for short prompts' }] },
      { role: 'model', parts: [{ text: 'I will inspect title generation.' }] },
    ];

    let captured = '';
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history,
      generateJsonResult: async (opts: unknown) => {
        captured = JSON.stringify((opts as { contents: Content[] }).contents);
        return { title: 'Fix auto title prompts' };
      },
    });

    await tryGenerateSessionTitle(config, new AbortController().signal);

    expect(captured).not.toContain('STARTUP_SKILL_LIST');
    expect(captured).toContain('fix auto title for short prompts');
  });

  it('strips system-reminder parts while keeping the real user prompt', async () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'start with titles' }] },
      { role: 'model', parts: [{ text: 'Ready.' }] },
      content(
        'user',
        { text: reminder('MID_SESSION_TOOL_METADATA') },
        { text: 'please add a regression test' },
      ),
      { role: 'model', parts: [{ text: 'I will add the test.' }] },
    ];

    let captured = '';
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history,
      generateJsonResult: async (opts: unknown) => {
        captured = JSON.stringify((opts as { contents: Content[] }).contents);
        return { title: 'Add title regression test' };
      },
    });

    await tryGenerateSessionTitle(config, new AbortController().signal);

    expect(captured).not.toContain('MID_SESSION_TOOL_METADATA');
    expect(captured).toContain('please add a regression test');
  });

  it('excludes UserPromptSubmit hook context from the title prompt', async () => {
    const history: Content[] = [
      content(
        'user',
        { text: 'Diagnose the parser CI failure.' },
        {
          text: wrapUserPromptSubmitContext(
            'UNRELATED_MEMORY_TOPIC '.repeat(80),
          ),
        },
      ),
      modelText('I will inspect the parser workflow.'),
    ];

    let captured = '';
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history,
      generateJsonResult: async (opts: unknown) => {
        captured = JSON.stringify((opts as { contents: Content[] }).contents);
        return { title: 'Diagnose parser CI failure' };
      },
    });

    await tryGenerateSessionTitle(config, new AbortController().signal);

    expect(captured).toContain('Diagnose the parser CI failure.');
    expect(captured).not.toContain('UNRELATED_MEMORY_TOPIC');
  });

  it('drops pure system-reminder messages from the title prompt', async () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'fix session titles' }] },
      { role: 'model', parts: [{ text: 'I found the title service.' }] },
      { role: 'user', parts: [{ text: reminder('ADDED_MCP_TOOLS') }] },
    ];

    let captured = '';
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history,
      generateJsonResult: async (opts: unknown) => {
        captured = JSON.stringify((opts as { contents: Content[] }).contents);
        return { title: 'Fix session titles' };
      },
    });

    await tryGenerateSessionTitle(config, new AbortController().signal);

    expect(captured).not.toContain('ADDED_MCP_TOOLS');
    expect(captured).toContain('fix session titles');
  });

  it('strips IDE-merged system reminders from title prompt text', async () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'inspect the selected file' }] },
      { role: 'model', parts: [{ text: 'I will inspect it.' }] },
      userText(`what does this function do?\n${reminder('IDE_SKILL_CONTEXT')}`),
    ];

    let captured = '';
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history,
      generateJsonResult: async (opts: unknown) => {
        captured = JSON.stringify((opts as { contents: Content[] }).contents);
        return { title: 'Inspect selected function' };
      },
    });

    await tryGenerateSessionTitle(config, new AbortController().signal);

    expect(captured).not.toContain('IDE_SKILL_CONTEXT');
    expect(captured).toContain('what does this function do?');
  });

  it('tail-slices conversations longer than 1000 characters', async () => {
    // A session that pivots mid-conversation — the final topic is what the
    // title should reflect. Feeding the head risks titling the session by
    // what the user opened with rather than what they ended up doing.
    //
    // 日本語
    // 会話の途中で話題が変わったセッションでは、最終的な話題をタイトルに
    // 反映させます。先頭からの内容を与えると、ユーザーが最終的に行った作業よりも
    // 初めに取り上げた内容に基づくタイトルが付くおそれがあります。
    const longUserText = 'BEGIN_HEAD ' + 'x'.repeat(3000);
    const history: Content[] = [
      userText(longUserText),
      modelText('Old topic'),
      userText('RECENT_USER_MARKER'),
      modelText('END_MODEL_MARKER'),
    ];

    // 【補足】先頭に 3000 文字超の古い発言（BEGIN_HEAD）、末尾に最近のマーカーを置き、
    // プロンプトに入る会話テキストが末尾側 1000 文字に切り詰められる（先頭が落ちる）ことを確認する。
    // 会話は "User: ..." の形式で整形されることも併せて確かめている。
    let captured: string | null = null;
    const generateJson = vi.fn(async (opts: { contents: Content[] }) => {
      captured = opts.contents[0]?.parts?.[0]?.text ?? '';
      return { title: 'Long session' };
    });
    const config = {
      getFastModel: vi.fn(() => 'qwen-turbo'),
      getModel: vi.fn(() => 'qwen-plus'),
      getLlmClient: vi.fn(() => ({
        getHistoryShallow: () => history,
        getChat: () => ({
          getHistory: () => history,
        }),
      })),
      getBaseLlmClient: vi.fn(() => ({ generateJson })),
    } as unknown as Config;

    await tryGenerateSessionTitle(config, new AbortController().signal);

    expect(captured).not.toBeNull();
    expect(captured).toContain('User: RECENT_USER_MARKER');
    expect(captured).toContain('END_MODEL_MARKER');
    expect(captured).not.toContain('BEGIN_HEAD');
  });
});

// 【補足】出力言語設定（#16793）に応じてタイトル生成のシステム指示（systemInstruction）が変わることのテスト。
// 出力言語設定ファイル（output-language.md）は Config.getOutputLanguageFilePath() で場所が分かり、
// 中に `<!-- qwen-code:llm-output-language: auto -->` のようなマーカーがある。
// - auto / 設定無し / ファイル無し / 空ファイル → 「ユーザーの発言の主な言語で書け」というルールと、
//   CJK 向けの文字数目安（8〜20 文字）を使う
// - 固定言語（English 等）やマーカー無しの手書きルール → 通常の英語向けルール（3〜7 語、Sentence case）
//   にファイル内容を追記する
describe('tryGenerateSessionTitle output language (#16793)', () => {
  const CONVERSATION_LANGUAGE_RULE =
    "Write the title in the main language of the user's messages";
  const PLAIN_RULES =
    '- 3-7 words.\n- Sentence case: capitalize only the first word and proper nouns. NOT Title Case.\n- No trailing punctuation.';

  // 【補足】指定の言語設定でタイトル生成を 1 回実行し、generateJson に渡されたリクエストを返すヘルパー。
  // outputLanguage の意味: undefined = 設定ファイルのパス自体が無い、null = パスはあるがファイルが存在しない、
  // 文字列 = その内容でファイルを書く。戻り値の transcript はプロンプト本文から
  // "Conversation so far:" と "Generate the session title now." に挟まれた会話部分を正規表現で抜き出したもの。
  // preferencePathReads は設定ファイルのパスを何回問い合わせたか（1 回だけ読む＝一貫したスナップショットの確認用）。
  async function titleRequestFor(
    outputLanguage: string | undefined | null,
    history = [
      userText('请解释工作流依赖检查的原理'),
      modelText('依赖检查会先解析工作流的依赖图。'),
    ],
    userDisplayTexts: readonly string[] = [],
  ) {
    const dir = await mkdtemp(path.join(tmpdir(), 'session-title-lang-'));
    try {
      let outputLanguageFilePath: string | undefined;
      if (outputLanguage !== undefined) {
        outputLanguageFilePath = path.join(dir, 'output-language.md');
        if (outputLanguage !== null) {
          await writeFile(outputLanguageFilePath, outputLanguage);
        }
      }
      const { config, generateJson } = makeConfig({
        history,
        fastModel: 'qwen-turbo',
        outputLanguageFilePath,
        generateJsonResult: { title: '解释工作流依赖检查原理' },
      });
      const outcome = await tryGenerateSessionTitle(
        config,
        new AbortController().signal,
        userDisplayTexts,
      );
      expect(outcome.ok).toBe(true);
      const request = generateJson.mock.calls[0][0] as {
        systemInstruction: string;
        schema: { properties: { title: { description: string } } };
        contents: Content[];
      };
      const transcript = request.contents[0]?.parts?.[0]?.text?.match(
        /^Conversation so far:\n([\s\S]*)\n\nGenerate the session title now\./,
      )?.[1];
      return {
        ...request,
        transcript,
        preferencePathReads: vi.mocked(config.getOutputLanguageFilePath).mock
          .calls.length,
      };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // 【補足】AUTO_FILE は「入力と同じ言語で応答」の自動設定、FIXED_FILE は「常に英語」の固定設定の
  // 設定ファイル内容の見本。マーカーコメントの値（auto / English）で判定される。
  const AUTO_FILE = `# Output language preference: auto
<!-- qwen-code:llm-output-language: auto -->

## Rule
Respond in the same language as the user's input.

## Exception
If the user explicitly requests a response in a specific language, switch to that language.`;
  const FIXED_FILE = `# Output language preference: English
<!-- qwen-code:llm-output-language: English -->

## Rule
You MUST always respond in **English** regardless of the user's input language.`;

  // 【補足】auto 設定時の指示文の中身を細かく確認する: 会話言語ルール、CJK の文字数目安、固有名詞を
  // 翻訳・音写しない指示、英語向けルールを含まないこと、スキーマの説明文、設定ファイル全文の追記、
  // そして「ここでの user's input は会話中の人間の発言を指す」という補足文。
  it('asks for the conversation language under the auto preference', async () => {
    const { systemInstruction: instruction, schema } =
      await titleRequestFor(AUTO_FILE);
    expect(instruction).toContain(CONVERSATION_LANGUAGE_RULE);
    expect(instruction).toContain(
      '- 3-7 words, or about 8-20 characters for Chinese, Japanese or Korean.',
    );
    expect(instruction).toContain('Do not translate or transliterate them');
    expect(instruction).not.toContain(PLAIN_RULES);
    expect(instruction).toMatch(/^Generate a concise title that captures/);
    expect(schema.properties.title.description).toContain('8-20 characters');
    expect(instruction).toContain(
      "This preference overrides any earlier language-selection rule in this system instruction.\n\nFor this title, the user's input means the human user's messages in the conversation transcript. Apply any language exception to those same messages.",
    );
    expect(instruction).toContain(AUTO_FILE);
  });

  // 【補足】設定ファイルを 2 回読むと、間に書き換わった場合に「プロンプトの選択」と「追記するルール」が
  // 食い違う恐れがある。パスの問い合わせが 1 回だけ＝1 つのスナップショットで両方を決めていることを確認する。
  it('uses one preference snapshot to choose the prompt and append the rule', async () => {
    const request = await titleRequestFor(AUTO_FILE);
    expect(request.preferencePathReads).toBe(1);
  });

  // 【補足】次の 2 つは 1000 文字の会話予算の配分を確認する。単純に末尾 1000 文字を取ると、
  // 長いログを貼った発言や長いアシスタント応答で、冒頭の「人間の質問」が押し出されてしまう。
  // auto（会話言語）モードでは、質問（先頭）と最新の詳細（末尾）の両方を残しつつ長さはちょうど 1000 にする。
  it('keeps the question and latest log details in a long projected user turn', async () => {
    const question = '请排查工作流失败的原因。';
    const logs = 'Dependency check did not complete.\n'.repeat(50);
    const { transcript } = await titleRequestFor(AUTO_FILE, DIALOG_HISTORY, [
      `${question}\n${logs}LATEST_LOG_ENTRY`,
    ]);

    expect(transcript).toContain(question);
    expect(transcript).toContain('LATEST_LOG_ENTRY');
    expect(transcript).toHaveLength(1000);
  });

  it('keeps the human prompt when an assistant reply fills the transcript budget', async () => {
    const question = '¿Por qué falló el flujo de trabajo?';
    const answer = 'The dependency checker stopped. '.repeat(50);
    const { transcript } = await titleRequestFor(undefined, [
      userText(question),
      modelText(answer + 'LATEST_REPLY_DETAIL'),
    ]);

    expect(transcript).toContain(question);
    expect(transcript).toContain('LATEST_REPLY_DETAIL');
    expect(transcript).toHaveLength(1000);
  });

  // 【補足】閉じられていない壊れたマーカーの後ろに正しいマーカーがある場合でも、正しい方を見つけて
  // auto と判定できることを確認する（最初のマーカーで探索を諦めない）。
  it('finds a complete marker after an unterminated marker', async () => {
    const malformed = '<!-- qwen-code:llm-output-language:' + ' '.repeat(4000);
    const { systemInstruction } = await titleRequestFor(
      `${malformed}x <!-- qwen-code:llm-output-language: auto -->`,
    );
    expect(systemInstruction).toContain(CONVERSATION_LANGUAGE_RULE);
  });

  // 【補足】非同期処理の途中（設定ファイルの読み込み等で await している間）に高速モデル設定が消えても、
  // 開始時に選んだモデル名で呼び出しと結果（modelUsed）を一貫させることを確認する。
  // tryGenerateSessionTitle を await せずに Promise として持っておき、その間に getFastModel の戻り値を変える。
  it('keeps the selected fast model when the setting changes during setup', async () => {
    const { config, generateJson } = makeConfig({
      history: DIALOG_HISTORY,
      fastModel: 'qwen-turbo',
      generateJsonResult: { title: 'Fix mobile login' },
    });
    const outcome = tryGenerateSessionTitle(
      config,
      new AbortController().signal,
    );
    vi.mocked(config.getFastModel).mockReturnValue(undefined);

    await expect(outcome).resolves.toMatchObject({
      ok: true,
      modelUsed: 'qwen-turbo',
    });
    expect(generateJson).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'qwen-turbo' }),
    );
  });

  // 【補足】設定が無い・ファイルが無い・空の場合は、auto と同じ会話言語ルールにフォールバックする。
  it.each([
    ['no preference file is configured', undefined],
    ['the configured file is missing', null],
    ['the file is blank', '  \n'],
  ])(
    'asks for the conversation language when %s',
    async (_label, outputLanguage) => {
      const { systemInstruction: instruction, schema } =
        await titleRequestFor(outputLanguage);
      expect(instruction).toContain(CONVERSATION_LANGUAGE_RULE);
      expect(instruction).not.toContain(PLAIN_RULES);
      expect(schema.properties.title.description).toContain('8-20 characters');
    },
  );

  // 【補足】固定言語やマーカー無しの手書きルールでは、従来の英語向けルールと設定内容の追記を使う。
  // この場合の会話予算は従来どおり単純に末尾 1000 文字（answer.slice(-1000)）である点も確認している。
  it.each([
    ['a fixed language', FIXED_FILE],
    ['a hand-written rule without the marker', '请始终用中文回答。'],
  ])('keeps the plain title rules for %s', async (_label, outputLanguage) => {
    const answer =
      'The dependency checker stopped. '.repeat(50) + 'Latest detail';
    const {
      systemInstruction: instruction,
      schema,
      transcript,
    } = await titleRequestFor(outputLanguage, [
      userText('请排查工作流失败的原因。'),
      modelText(answer),
    ]);
    expect(instruction).toContain(PLAIN_RULES);
    expect(instruction).not.toContain(CONVERSATION_LANGUAGE_RULE);
    expect(instruction).not.toContain('Chinese, Japanese or Korean');
    expect(instruction).toContain(outputLanguage.trim());
    expect(schema.properties.title.description).toBe(
      'A concise sentence-case session title, 3-7 words, no trailing punctuation.',
    );
    expect(transcript).toBe(answer.slice(-1000));
  });
});

// 【補足】sanitizeTitle() 単体のテスト。モデルが返したタイトル文字列を、一覧表示・JSONL 保存に安全な形へ
// 整える関数（Markdown 記号・末尾句読点・余分な空白・制御文字の除去、最大長での切り詰め）。
describe('sanitizeTitle', () => {
  it('strips leading and trailing markdown markers', () => {
    expect(sanitizeTitle('> **Fix login button**')).toBe('Fix login button');
    expect(sanitizeTitle('- Fix login button')).toBe('Fix login button');
    expect(sanitizeTitle('`Fix login button`')).toBe('Fix login button');
  });

  it('strips trailing punctuation in ASCII and CJK', () => {
    expect(sanitizeTitle('Fix login button.')).toBe('Fix login button');
    expect(sanitizeTitle('修复登录按钮。')).toBe('修复登录按钮');
    expect(sanitizeTitle('修复登录按钮，')).toBe('修复登录按钮');
  });

  it('normalizes internal whitespace', () => {
    expect(sanitizeTitle('Fix   login   button')).toBe('Fix login button');
  });

  it('returns empty for noise-only input', () => {
    expect(sanitizeTitle('')).toBe('');
    expect(sanitizeTitle('   \n  ')).toBe('');
    expect(sanitizeTitle('...')).toBe('');
    expect(sanitizeTitle('**')).toBe('');
  });

  it('strips terminal escape sequences (ANSI, OSC-8, BEL)', () => {
    // SECURITY: title renders directly to terminal; escapes must not survive.
    //
    // 日本語
    // タイトルはターミナルに直接描画されるため、エスケープシーケンスを残してはいけません。
    expect(sanitizeTitle('\x1b[2J\x1b[HHello world')).toBe('Hello world');
    expect(sanitizeTitle('before\x07after')).toBe('before after');
    // OSC-8 hyperlink injection — opens a clickable link in supporting terminals.
    //
    // 日本語
    // 対応ターミナルでタイトル内にクリック可能なリンクが表示されないよう、OSC-8 のハイパーリンク制御を除去します。
    expect(sanitizeTitle('\x1b]8;;http://evil\x1b\\click\x1b]8;;\x1b\\')).toBe(
      'click',
    );
    // Null byte in value would otherwise corrupt the JSONL writer on some runtimes.
    //
    // 日本語
    // 値にヌルバイトが残ると、一部のランタイムで JSONL の書き込みが壊れます。
    expect(sanitizeTitle('a\x00b')).toBe('a b');
  });

  it('drops orphaned surrogates after max-length truncation', () => {
    // Build a title that lands a surrogate pair exactly at the truncation boundary.
    //
    // 日本語
    // 打ち切り位置にちょうどサロゲートペアがまたがるタイトルを作ります。
    const base = 'x'.repeat(199);
    // `"😀"` is a single emoji (two UTF-16 code units). After
    // slice(0, 200) we'd keep only the high surrogate.
    //
    // 日本語
    // `"😀"` は一つの絵文字で、UTF-16 では 2 コード単位です。
    // slice(0, 200) の直後は上位サロゲートだけが残る位置になります。
    const title = base + '😀!';
    const sanitized = sanitizeTitle(title);
    // High surrogate must not linger on its own.
    //
    // 日本語
    // 上位サロゲートが単独で残ってはいけません。
    // 【補足】正規表現の意味: 上位サロゲート（\uD800-\uDBFF）の直後に下位サロゲート（\uDC00-\uDFFF）が
    // 続かない＝ペアが壊れた文字。JS の文字列は UTF-16 なので、length や slice は「文字数」ではなく
    // 「コード単位数」で数える点が Java の String と同じく注意点になる。
    expect(sanitized).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(sanitized.length).toBeLessThanOrEqual(200);
  });
});

// 【補足】normalizeForEchoCompare() は、#9706 の「プロンプト例文のオウム返し」判定のために、
// モデルの出力と例文の両方を同じ規則で正規化（小文字化・端の句読点や括弧・空白の除去）する関数。
// 比較専用であり、実際に保存するタイトルには適用しない。
describe('normalizeForEchoCompare', () => {
  it('normalizes both sides of the echo comparison identically (#9772)', () => {
    // An example with edge punctuation must compare equal to the echo that
    // sanitizeTitle strips that punctuation off — otherwise the guard
    // silently misses it.
    //
    // 日本語
    // 端に句読点のある例も、sanitizeTitle がその句読点を取り除いた後の
    // 繰り返しと一致する必要があります。ここで一致しないと、
    // 判定が気付かないまま見落とします。
    expect(normalizeForEchoCompare('Fix CI!')).toBe(
      normalizeForEchoCompare('Fix CI'),
    );
    expect(normalizeForEchoCompare('"Fix CI!"')).toBe(
      normalizeForEchoCompare('fix ci'),
    );
    expect(normalizeForEchoCompare('重构鉴权！')).toBe(
      normalizeForEchoCompare('重构鉴权'),
    );
  });

  // 【補足】正規化しすぎると別のタイトルまで「例文と同じ」と誤判定してしまう。内部の括弧や語の違いは
  // 保たれ、別物として区別されることを確認する。
  it('keeps interior punctuation so distinct titles stay distinct', () => {
    expect(normalizeForEchoCompare('(WIP) Fix build')).not.toBe(
      normalizeForEchoCompare('WIP Fix build'.toLowerCase()),
    );
    expect(normalizeForEchoCompare('Fix login button styling')).not.toBe(
      normalizeForEchoCompare('Fix login button on mobile'),
    );
  });
});
