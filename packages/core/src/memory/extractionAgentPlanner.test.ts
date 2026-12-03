/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 自動メモリ抽出のサブエージェント（forked agent）を起動する
// ./extractionAgentPlanner.ts の runAutoMemoryExtractionByAgent() を検証する（呼び出し元は ./extract.ts の runAutoMemoryExtract()）。
// 実際のエージェント実行 runForkedAgent と、直近の会話履歴を返す getCacheSafeParams はモックにし、
// 「エージェントに何を渡すか」と「エージェントの結果をどう解釈するか」を検査する。主な観点:
// 1. 渡す内容: システムプロンプト・タスクプロンプトの指示文、ツール一覧、ターン数・時間の上限、今日の日付
// 2. 引き継ぐ履歴（extraHistory）の整形: system-reminder や思考（thought）の除去、末尾を「モデルの了解応答」で閉じる、
//    未応答の functionCall を残さない、スキップされた保留分（skippedHistory）の重複除去
// 3. 権限: シェル禁止、メモリルート外の読み書き禁止、ピン留めメモリと MEMORY.md の保護
// 4. 結果の解釈: 書き込みパスから更新トピック・スコープ（project / user）を判定、Windows パス区切りへの対応、
//    失敗・中断時の扱い（reconcileAll）
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { runAutoMemoryExtractionByAgent } from './extractionAgentPlanner.js';
import { scanAutoMemoryTopicDocuments } from './structured-scan.js';
import {
  AUTO_MEMORY_PINNED_DIRNAME,
  getAutoMemoryRoot,
  getUserAutoMemoryRoot,
} from './paths.js';
import { runForkedAgent, getCacheSafeParams } from '../agents/forkedAgent.js';
import { slimCompactionInput } from '../services/compactionInputSlimming.js';
import { ToolNames } from '../tools/tool-names.js';
import { formatDateForContext } from '../core/environmentContext.js';
import { AUTO_MEMORY_TREE_CATEGORIES } from './types.js';

// 【補足】既存メモリの走査（タスクプロンプトに載せる既存メモリ一覧の材料）を部分モックにする。
vi.mock('./structured-scan.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./structured-scan.js')>();
  return {
    ...actual,
    scanAutoMemoryTopicDocuments: vi.fn(),
    // Explicit mock so the production scan does not silently fall through
    // to the real filesystem (it would only "work" because /tmp/user-memory
    // doesn't exist and listMarkdownFiles swallows ENOENT). Each test that
    // cares about user docs sets a mockReturnValue.
    //
    // 日本語
    // 本番の走査が気付かないまま実ファイルシステムへ素通りしないよう、明示的にモックする（素通りしても
    // /tmp/user-memory が存在せず listMarkdownFiles が ENOENT を握りつぶすので、たまたま「動いて」しまうだけ）。
    // ユーザーの文書が関係するテストは、それぞれ mockReturnValue を設定する。
    scanUserAutoMemoryTopicDocuments: vi.fn().mockResolvedValue([]),
  };
});

// 【補足】メモリルートを固定パス（project = /tmp/auto-memory、user = /tmp/user-memory）にして、
// 書き込みパスからのスコープ判定や権限ルールの文言を予測可能にする。
vi.mock('./paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./paths.js')>();
  return {
    ...actual,
    getAutoMemoryRoot: vi.fn().mockReturnValue('/tmp/auto-memory'),
    getUserAutoMemoryRoot: vi.fn().mockReturnValue('/tmp/user-memory'),
  };
});

// 【補足】サブエージェントの実行（LLM 呼び出しを伴う）と、メインの会話の直近履歴の取得を完全にモックにする。
vi.mock('../agents/forkedAgent.js', () => ({
  runForkedAgent: vi.fn(),
  getCacheSafeParams: vi.fn(),
}));

describe('runAutoMemoryExtractionByAgent', () => {
  // 【補足】抽出処理が参照する Config のメソッドだけを持つモック。タイムアウト・最大ターン数は既定（undefined）を返し、
  // 実装側の既定値（2 分・5 ターン）が使われるようにしている。
  const mockConfig = {
    getSessionId: vi.fn().mockReturnValue('session-1'),
    getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
    getApprovalMode: vi.fn(),
    getMemoryAgentTimeoutMinutes: vi.fn().mockReturnValue(undefined),
    getMemoryAgentMaxTurns: vi.fn().mockReturnValue(undefined),
    getAutoMemoryPrompt: vi.fn().mockReturnValue('session routing contract'),
    getEffectiveInputModalities: vi.fn().mockReturnValue({}),
  } as unknown as Config;

  // Runs extraction after a completed forked run that touched `files`; the run
  // also reports them as `filesWritten` unless `written` is false.
  //
  // 日本語
  // `files` に触れて正常完了したフォーク実行の後で抽出を行う。`written` が false でない限り、
  // その実行はそれらのファイルを `filesWritten`（書き込み済み）としても報告する。
  // 【補足】written=false のときは filesRead（読み込み）として報告する。`{ written = true } = {}` は
  // 分割代入とデフォルト値を組み合わせた省略可能なオプション引数の書き方。
  function extract(files: string[], { written = true } = {}) {
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      finalText: '',
      filesTouched: files,
      ...(written ? { filesWritten: files } : { filesRead: files }),
    });
    return runAutoMemoryExtractionByAgent(mockConfig, '/tmp');
  }

  // 【補足】1 回目の runForkedAgent 呼び出しに渡されたオプション（プロンプト・履歴・設定など）を取り出す。
  const forkedCall = () => vi.mocked(runForkedAgent).mock.calls[0]?.[0];

  // 【補足】結果の更新トピック（順不同で含むか）と、project / user スコープの更新フラグをまとめて検証するヘルパー。
  // `Awaited<ReturnType<typeof f>>` は「関数 f が返す Promise の中身の型」を取り出す型演算。
  function expectScopes(
    result: Awaited<ReturnType<typeof runAutoMemoryExtractionByAgent>>,
    topics: string[],
    scopes: { project: boolean; user: boolean },
  ) {
    expect(result.touchedTopics).toEqual(expect.arrayContaining(topics));
    expect(result.touchedProjectScope).toBe(scopes.project);
    expect(result.touchedUserScope).toBe(scopes.user);
  }

  // 【補足】既定のテストデータ: 引き継ぐ履歴は「ユーザー: 簡潔な応答が好み」「モデル: 了解」の 2 件、
  // 既存メモリはプロジェクトルート配下の user/prefs.md 1 件。
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        { role: 'user', parts: [{ text: 'I prefer terse responses.' }] },
        { role: 'model', parts: [{ text: 'Understood.' }] },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    vi.mocked(scanAutoMemoryTopicDocuments).mockResolvedValue([
      {
        scope: 'project',
        type: 'user',
        filePath: '/tmp/auto-memory/user/prefs.md',
        relativePath: 'user/prefs.md',
        filename: 'prefs.md',
        title: 'User Memory',
        description: 'User preferences',
        category: 'uncategorized',
        keywords: [],
        usageScenarios: [],
        body: '- Existing terse preference.',
        mtimeMs: 1,
      },
    ]);
  });

  // 【補足】基本ケース。エージェントが project ルートの user/prefs.md を書いたとき、結果の更新トピックが ['user']、
  // project スコープ更新、通知メッセージ "Managed auto-memory updated: user.md" になることを確認する。
  // あわせて runForkedAgent に渡す設定（セッション ID での履歴取得、使えるツール 5 種、既定の 5 ターン・2 分）と、
  // システムプロンプトの必須の指示（全カテゴリ名、キーワードの書き方、64 文字以内、強調記法・空行の書式維持）を確認する。
  it('derives touchedTopics from write receipts and returns systemMessage', async () => {
    const result = await extract(['/tmp/auto-memory/user/prefs.md']);

    expect(result).toEqual({
      touchedTopics: ['user'],
      touchedProjectScope: true,
      touchedUserScope: false,
      hasToolActivity: true,
      extractorEngaged: true,
      systemMessage: 'Managed auto-memory updated: user.md',
    });
    expect(getCacheSafeParams).toHaveBeenCalledWith('session-1');
    expect(runForkedAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        systemPrompt: expect.stringMatching(
          /category[\s\S]*usage_scenarios[\s\S]*discriminative retrieval terms or short phrases/,
        ),
        tools: ['read_file', 'grep_search', 'glob', 'write_file', 'edit'],
        maxTurns: 5,
        maxTimeMinutes: 2,
      }),
    );
    const systemPrompt =
      vi.mocked(runForkedAgent).mock.calls[0]?.[0].systemPrompt;
    for (const category of AUTO_MEMORY_TREE_CATEGORIES) {
      expect(systemPrompt).toContain(category);
    }
    expect(systemPrompt).toContain('at most 64 characters');
    expect(systemPrompt).toContain(
      'When editing an existing memory file, preserve its existing emphasis delimiter style',
    );
    expect(systemPrompt).toContain(
      'For new files, follow the format reference and keep emphasis style consistent within each file.',
    );
    expect(systemPrompt).toContain('Keep a blank line before and after lists.');
  });

  // 【補足】ユーザーが述べた規則の条件（範囲・順序・前提・例外・義務の強さ）を勝手に変えず原文どおり保存し、
  // 根拠のない条件を付け足さず、規則と条件を同じファイルにまとめるよう指示していることを確認する。
  it('instructs the extractor to preserve user-authored conditions', async () => {
    await extract([]);

    const systemPrompt = forkedCall()?.systemPrompt;
    expect(systemPrompt).toContain(
      "Keep the user's original scope, ordering, prerequisites, exceptions, and level of obligation",
    );
    expect(systemPrompt).toContain(
      'Leave unsupported conditions and fallbacks out of every saved field',
    );
    expect(systemPrompt).toContain('copy the rule and its qualifiers verbatim');
    expect(systemPrompt).toContain(
      'Ordering by itself leaves outcomes unspecified',
    );
    expect(systemPrompt).toContain(
      'Keep a rule and all the conditions and exceptions that govern it in the same file',
    );
  });

  // 【補足】引き継ぐ履歴の整形の検証。<system-reminder> ブロック（スキル一覧などの実行時注入）と思考（thought: true のパート）は
  // 取り除き、ツール呼び出し（functionCall）とその結果（functionResponse）は残すことを確認する。
  // ツールのやり取りを残すのは、そのターンが既存メモリを読んだだけかを抽出器が判断できるようにするため。
  it('strips runtime reminders and hidden reasoning from inherited history', async () => {
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        {
          role: 'user',
          parts: [
            {
              text: '<system-reminder>skill catalog</system-reminder>\n\nRemember that I prefer concise replies.',
            },
          ],
        },
        {
          role: 'model',
          parts: [
            { thought: true, text: 'hidden reasoning' },
            { functionCall: { name: 'read_file', args: { path: '/tmp/a' } } },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'read_file',
                response: { output: 'large tool result' },
              },
            },
          ],
        },
        { role: 'model', parts: [{ text: 'Understood.' }] },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      filesTouched: [],
      filesWritten: [],
    });

    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp');

    expect(vi.mocked(runForkedAgent).mock.calls[0]?.[0].extraHistory).toEqual([
      {
        role: 'user',
        parts: [{ text: 'Remember that I prefer concise replies.' }],
      },
      {
        role: 'model',
        parts: [
          { functionCall: { name: 'read_file', args: { path: '/tmp/a' } } },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'read_file',
              response: { output: 'large tool result' },
            },
          },
        ],
      },
      { role: 'model', parts: [{ text: 'Understood.' }] },
    ]);
  });

  // 【補足】リマインダーだけのメッセージは、空の parts を持つメッセージとして残すのではなく、メッセージごと削除されることを確認する。
  it('drops a reminder-only message instead of inheriting it with empty parts', async () => {
    // A reminder-only `Content` is the common structural shape — the startup
    // skill-catalog prelude and mid-history MCP added-tool announcements are
    // emitted as their own part — and dropping those whole messages is where
    // this PR's token saving comes from. `parts.length > 0 ? … : []` is the
    // branch doing it: keeping the message would hand the forked agent a
    // `Content` with `parts: []` and put the reminder tokens right back.
    //
    // 日本語
    // リマインダーだけの `Content` はよくある構造の形である（起動時のスキル一覧の前置きや、履歴途中の MCP ツール追加の告知は
    // それ自体が独立したパートとして出力される）。そうしたメッセージを丸ごと落とすことが、この PR によるトークン削減の源泉になっている。
    // それを行っているのが `parts.length > 0 ? … : []` の分岐で、メッセージを残すとフォークしたエージェントに
    // `parts: []` の `Content` を渡すことになり、リマインダーのトークンをそのまま戻してしまう。
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        {
          role: 'user',
          parts: [
            {
              text: '<system-reminder>\n<available_skills>\n<skill>\n<name>pdf</name>\n<description>Work with PDF files.</description>\n</skill>\n</available_skills>\n</system-reminder>',
            },
          ],
        },
        { role: 'user', parts: [{ text: 'Remember that I prefer tabs.' }] },
        {
          role: 'model',
          parts: [
            { text: '<system-reminder>Context refreshed.</system-reminder>' },
          ],
        },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      filesTouched: [],
      filesWritten: [],
    });

    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp');

    // Both reminder-only messages are gone entirely — no empty-`parts` entry
    // survives — the real turn is kept, and the resulting `user` tail is closed
    // with a model ack so `extraHistory` stays non-empty and alternates.
    //
    // 日本語
    // リマインダーだけの 2 つのメッセージは完全に消え（空の `parts` のエントリは 1 つも残らない）、本物のターンは残る。
    // 結果として末尾になった `user` はモデルの了解応答で閉じられるので、`extraHistory` は空にならず、ユーザー/モデルが交互に並ぶ。
    expect(vi.mocked(runForkedAgent).mock.calls[0]?.[0].extraHistory).toEqual([
      { role: 'user', parts: [{ text: 'Remember that I prefer tabs.' }] },
      { role: 'model', parts: [{ text: 'Acknowledged.' }] },
    ]);
  });

  // 【補足】すべてのメッセージが整形で消える場合、引き継ぐ履歴は空配列になる（範囲外アクセスなどで壊れない）ことを確認する。
  it('inherits no history when every message sanitizes away', async () => {
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        {
          role: 'user',
          parts: [{ text: '<system-reminder>skill catalog</system-reminder>' }],
        },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      filesTouched: [],
      filesWritten: [],
    });

    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp');

    // The `sanitized.length === 0` guard returns `[]` instead of falling
    // through to the tail handling, which would read `sanitized[-1]`. An empty
    // `extraHistory` makes forkedAgent skip `initialMessages`, so the child
    // rebuilds its own env prelude — deliberate, and now pinned.
    //
    // 日本語
    // `sanitized.length === 0` のガードは、末尾の処理へ進んで `sanitized[-1]` を読む代わりに `[]` を返す。
    // `extraHistory` が空だと forkedAgent は `initialMessages` を省くので、子エージェントは自分で環境の前置き
    // （env prelude）を作り直す。これは意図的な動作で、ここでそれを固定している。
    expect(vi.mocked(runForkedAgent).mock.calls[0]?.[0].extraHistory).toEqual(
      [],
    );
  });

  // 【補足】末尾のモデルのメッセージが思考だけで整形により消えた場合でも、抽出のきっかけになった直前のユーザー発言を捨てず、
  // 'Acknowledged.' を補って交互の並びにすることを確認する。
  it('keeps the triggering turn when sanitization empties the trailing model message', async () => {
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        { role: 'user', parts: [{ text: 'Remember I prefer tabs.' }] },
        { role: 'model', parts: [{ thought: true, text: 'reasoning' }] },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      filesTouched: [],
      filesWritten: [],
    });

    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp');

    // The thought-only model message sanitizes away, leaving a `user` tail.
    // Dropping it would hand the extractor an empty history (forkedAgent
    // turns `[]` into `initialMessages: undefined`), so the turn that
    // triggered extraction is kept and closed with a model ack instead.
    //
    // 日本語
    // 思考だけのモデルのメッセージは整形で消え、末尾が `user` になる。これを落とすと抽出器に空の履歴を渡してしまう
    // （forkedAgent は `[]` を `initialMessages: undefined` にする）ので、代わりに抽出のきっかけとなったターンを残し、
    // モデルの了解応答で閉じる。
    expect(vi.mocked(runForkedAgent).mock.calls[0]?.[0].extraHistory).toEqual([
      { role: 'user', parts: [{ text: 'Remember I prefer tabs.' }] },
      { role: 'model', parts: [{ text: 'Acknowledged.' }] },
    ]);
  });

  // 【補足】functionCall → functionResponse → 思考だけのモデル、という履歴で、末尾の思考が消えても
  // 本物の functionResponse を削らず、未応答の functionCall を末尾に残さないことを確認する。
  it('never leaves an unanswered functionCall at the tail of the inherited history', async () => {
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-1',
                name: 'read_file',
                args: { path: '/tmp/a' },
              },
            },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'read_file',
                response: { output: 'real tool result' },
              },
            },
          ],
        },
        { role: 'model', parts: [{ thought: true, text: 'reasoning' }] },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      filesTouched: [],
      filesWritten: [],
    });

    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp');

    // A one-shot trailing trim would delete the real `functionResponse` and
    // leave `functionCall` open at the tail, which the client then closes by
    // synthesizing an *error* response — telling the extractor its parent's
    // successful call failed.
    //
    // 日本語
    // 末尾を 1 回だけ削る方式だと、本物の `functionResponse` を消して `functionCall` を末尾に開いたまま残してしまう。
    // するとクライアントはそれを閉じるために *エラー* の応答を合成し、親の成功した呼び出しが失敗したと抽出器に伝えてしまう。
    expect(vi.mocked(runForkedAgent).mock.calls[0]?.[0].extraHistory).toEqual([
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'call-1',
              name: 'read_file',
              args: { path: '/tmp/a' },
            },
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call-1',
              name: 'read_file',
              response: { output: 'real tool result' },
            },
          },
        ],
      },
      { role: 'model', parts: [{ text: 'Acknowledged.' }] },
    ]);
  });

  // 【補足】タスクプロンプトに今日の日付が含まれることを確認する。
  it("states today's date in the task prompt", async () => {
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      finalText: '',
      filesTouched: [],
    });

    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp');

    // The inherited history is scrubbed of `<system-reminder>` blocks, and
    // those are the only carrier of the date; passing extraHistory also
    // suppresses the fork's env bootstrap. Without this line the prompt's
    // "convert relative dates to absolute dates" rule is unanswerable.
    //
    // 日本語
    // 引き継いだ履歴からは `<system-reminder>` ブロックが取り除かれており、日付を運んでいたのはそれだけである。
    // また extraHistory を渡すと、フォークの環境ブートストラップも行われない。この行が無いと、プロンプトの
    // 「相対的な日付（例: 昨日）を絶対的な日付に変換せよ」という規則に従いようがない。
    const call = vi.mocked(runForkedAgent).mock.calls[0]?.[0];
    expect(call?.taskPrompt).toContain(`Today's date is`);
    expect(call?.taskPrompt).toContain(formatDateForContext());
  });

  // 【補足】サブエージェント用の設定では getAutoMemoryPrompt() が空文字になり、メイン会話向けの
  // 自動メモリの利用規約（routing contract）を引き継がないことを確認する。
  it('does not inherit the session auto-memory routing contract', async () => {
    // The session contract routes body access through search_memory /
    // manage_memory — tools this agent does not have — and forbids the
    // direct file tools it does have. The extraction prompt already embeds
    // the frontmatter reference, so blanking the inherited section loses
    // nothing.
    //
    // 日本語
    // セッションの規約は、本文へのアクセスを search_memory / manage_memory（このエージェントが持たないツール）経由に
    // 誘導し、このエージェントが持っている直接のファイルツールを禁じている。抽出用プロンプトには既に frontmatter の
    // 書式リファレンスが埋め込まれているので、引き継ぐセクションを空にしても失うものは無い。
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      finalText: '',
      filesTouched: [],
      filesWritten: [],
    });

    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp');

    const call = vi.mocked(runForkedAgent).mock.calls[0]?.[0];
    expect(call?.config.getAutoMemoryPrompt()).toBe('');
    expect(call?.systemPrompt).toContain('Memory file format reference:');
  });

  // 【補足】設定値（メモリエージェントのタイムアウト分数・最大ターン数）が runForkedAgent の maxTimeMinutes / maxTurns に
  // そのまま渡ることを確認する。0（制限なしを表す番兵値）も既定値に置き換えられずに渡ることが重要
  // （`?? 既定値` は null/undefined のときだけ既定値を使い、0 はそのまま通す。`||` だと 0 が既定値に化ける）。
  // `as const` によりタプルの各要素がリテラル型になり、mockConfig[getter] のキー指定が型安全になる。
  // `{ [param]: value }` は計算されたプロパティ名（computed property name）。
  it.each([
    [
      'threads the configured memory agent timeout into the forked agent',
      'getMemoryAgentTimeoutMinutes',
      'maxTimeMinutes',
      30,
    ],
    [
      'passes 0 through to disable the time limit',
      'getMemoryAgentTimeoutMinutes',
      'maxTimeMinutes',
      0,
    ],
    [
      'threads the configured memory agent turn limit into the forked agent',
      'getMemoryAgentMaxTurns',
      'maxTurns',
      25,
    ],
    [
      'passes the zero turn-limit sentinel through to the forked agent',
      'getMemoryAgentMaxTurns',
      'maxTurns',
      0,
    ],
  ] as const)('%s', async (_title, getter, param, value) => {
    vi.mocked(mockConfig[getter]).mockReturnValueOnce(value);

    await extract([]);

    expect(runForkedAgent).toHaveBeenCalledWith(
      expect.objectContaining({ [param]: value }),
    );
  });

  // 【補足】エージェントが何のファイルにも触れなかった場合、更新なし・ツール活動なし・関与なし・通知なしになることを確認する。
  it('returns empty touchedTopics when agent touches no files', async () => {
    const result = await extract([]);
    expect(result).toEqual({
      touchedTopics: [],
      touchedProjectScope: false,
      touchedUserScope: false,
      hasToolActivity: false,
      extractorEngaged: false,
      systemMessage: undefined,
    });
  });

  // 【補足】「抽出器が関与した（extractorEngaged）」とみなすのは、メモリルート内のファイルの読み込みに成功した場合だけであることを確認する。
  // 存在しないファイルに触れた（filesTouched）だけ、またはメモリ外のファイルを読んだだけでは関与とみなさない。
  // 一方 hasToolActivity は、MEMORY.md 以外のファイルに触れていれば true になる。
  it.each([
    { filesRead: [], engaged: false },
    { filesRead: ['/tmp/outside.md'], engaged: false },
    { filesRead: ['/tmp/auto-memory/user/prefs.md'], engaged: true },
  ])(
    'counts only successful memory-scoped reads as engagement: %j',
    async ({ filesRead, engaged }) => {
      vi.mocked(runForkedAgent).mockResolvedValue({
        status: 'completed',
        filesTouched: ['/tmp/auto-memory/user/missing.md'],
        filesRead,
        filesWritten: [],
      });
      const result = await runAutoMemoryExtractionByAgent(mockConfig, '/tmp');
      expect(result.hasToolActivity).toBe(true);
      expect(result.extractorEngaged).toBe(engaged);
      expect(result.touchedTopics).toEqual([]);
    },
  );

  // 【補足】スキップされた保留中の履歴（skippedHistory、#13004）が、取得済みの直近履歴（tail）に含まれていない場合、
  // 履歴の先頭に置かれ、その後ろに tail が続くことを確認する。抽出されずに失われるターンを作らないため。
  it('preserves skipped history when the live captured tail no longer contains it', async () => {
    const skipped = {
      role: 'user',
      parts: [{ text: 'Remember that I prefer reviews in Chinese.' }],
    };
    await extract([]);
    vi.mocked(runForkedAgent).mockClear();
    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp', [skipped]);
    expect(forkedCall()?.extraHistory?.[0]).toEqual(skipped);
    expect(forkedCall()?.extraHistory).toContainEqual({
      role: 'user',
      parts: [{ text: 'I prefer terse responses.' }],
    });
  });

  // 【補足】保留分 [turn1, reply1, turn2, reply2] と tail [turn2, reply2, turn3, reply3] が重なる場合、
  // tail に無い turn1・reply1 だけを先頭に足し、turn2・reply2 を二重に渡さないことを確認する。
  it('forwards only the skipped entries the captured tail no longer holds', async () => {
    // The parked slice and the captured tail are separate copies of the same
    // live history, so their shared entries are equal by value, not identity.
    // 日本語: 保留された部分と取得した末尾は同じ現在の履歴の別々のコピーなので、共通のエントリは同一オブジェクトではなく値として等しい。
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        { role: 'user', parts: [{ text: 'turn 2' }] },
        { role: 'model', parts: [{ text: 'reply 2' }] },
        { role: 'user', parts: [{ text: 'turn 3' }] },
        { role: 'model', parts: [{ text: 'reply 3' }] },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp', [
      { role: 'user', parts: [{ text: 'turn 1' }] },
      { role: 'model', parts: [{ text: 'reply 1' }] },
      { role: 'user', parts: [{ text: 'turn 2' }] },
      { role: 'model', parts: [{ text: 'reply 2' }] },
    ]);
    const texts = (forkedCall()?.extraHistory ?? []).flatMap((entry) =>
      (entry.parts ?? []).map((part) => part.text),
    );
    expect(texts).toEqual([
      'turn 1',
      'reply 1',
      'turn 2',
      'reply 2',
      'turn 3',
      'reply 3',
    ]);
  });

  // 【補足】tail が保留分より前から始まり、保留分全体を連続して含んでいる場合、保留分を丸ごと捨てる（turn 2 は 1 回だけ）ことを確認する。
  it('drops a parked slice the captured tail covers from before it', async () => {
    // The close-flush shape: the tail is the whole short history, so it starts
    // before the parked slice instead of inside it. Whole-slice contiguity is
    // the only proof that the slice is covered, and it must drop it entirely.
    //
    // 日本語
    // 終了時フラッシュ（close-flush）の形: tail は短い履歴全体なので、保留部分の途中ではなく、それより前から始まる。
    // 保留部分全体が連続して現れることだけが、それが含まれていることの証明であり、その場合は丸ごと捨てなければならない。
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        { role: 'user', parts: [{ text: 'turn 0' }] },
        { role: 'model', parts: [{ text: 'reply 0' }] },
        { role: 'user', parts: [{ text: 'turn 1' }] },
        { role: 'model', parts: [{ text: 'reply 1' }] },
        { role: 'user', parts: [{ text: 'turn 2' }] },
        { role: 'model', parts: [{ text: 'reply 2' }] },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp', [
      { role: 'user', parts: [{ text: 'turn 2' }] },
      { role: 'model', parts: [{ text: 'reply 2' }] },
    ]);
    const texts = (forkedCall()?.extraHistory ?? []).flatMap((entry) =>
      (entry.parts ?? []).map((part) => part.text),
    );
    expect(texts.filter((text) => text === 'turn 2')).toHaveLength(1);
    expect(texts).toEqual([
      'turn 0',
      'reply 0',
      'turn 1',
      'reply 1',
      'turn 2',
      'reply 2',
    ]);
  });

  // 【補足】tail 側では画像がプレースホルダーのテキストに置き換えられ（slimCompactionInput による軽量化）、隣接するユーザー発言が
  // 結合されている。保留分も同じ方法で軽量化してから比較するので「含まれている」と判定でき、保留分を先頭に足さず、
  // 画像データ（inlineData）も再送しないことを確認する。
  it('drops a parked slice whose captured copy was slimmed and curated', async () => {
    // The tail is the curated, slimmed rendering of raw history: media became
    // placeholder text and adjacent user entries merged. The slice is still
    // covered, so it must neither come first again nor re-ship the media.
    //
    // 日本語
    // tail は生の履歴を整形・軽量化したもの: メディアはプレースホルダーのテキストになり、隣接するユーザーのエントリは結合されている。
    // それでも保留部分は含まれているので、再び先頭に来てはならず、メディアを再送してもならない。
    const image = { inlineData: { mimeType: 'image/png', data: 'AAAA' } };
    const [placeholder] = slimCompactionInput([
      { role: 'user', parts: [image] },
    ]).slimmedHistory[0].parts!;
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        { role: 'user', parts: [{ text: 'turn 0' }] },
        { role: 'model', parts: [{ text: 'reply 0' }] },
        {
          role: 'user',
          parts: [{ text: 'Remember: target release/2.6.' }, placeholder],
        },
        { role: 'model', parts: [{ text: 'reply 1' }] },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp', [
      { role: 'user', parts: [{ text: 'Remember: target release/2.6.' }] },
      { role: 'user', parts: [image] },
      { role: 'model', parts: [{ text: 'reply 1' }] },
    ]);
    const history = forkedCall()?.extraHistory ?? [];
    expect(history[0]?.parts?.[0]?.text).toBe('turn 0');
    expect(
      history.flatMap((entry) => entry.parts ?? []).some((p) => p.inlineData),
    ).toBe(false);
    expect(
      history
        .flatMap((entry) => (entry.parts ?? []).map((part) => part.text))
        .filter((text) => text === 'reply 1'),
    ).toHaveLength(1);
  });

  // 【補足】モデルが画像入力に対応している（getEffectiveInputModalities が image: true）ため tail に画像が残っている場合、
  // 保留分の画像と照合して重複と判定し、画像を 1 回だけ渡すことを確認する。
  it('ships a supported image once when the captured tail kept it', async () => {
    const image = { inlineData: { mimeType: 'image/png', data: 'AAAA' } };
    vi.mocked(mockConfig.getEffectiveInputModalities).mockReturnValueOnce({
      image: true,
    });
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        { role: 'user', parts: [{ text: 'turn 0' }] },
        { role: 'model', parts: [{ text: 'reply 0' }] },
        { role: 'user', parts: [image] },
        { role: 'model', parts: [{ text: 'reply 1' }] },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp', [
      { role: 'user', parts: [image] },
      { role: 'model', parts: [{ text: 'reply 1' }] },
    ]);
    const parts = (forkedCall()?.extraHistory ?? []).flatMap(
      (entry) => entry.parts ?? [],
    );
    expect(parts.filter((part) => part.inlineData)).toHaveLength(1);
  });

  // 【補足】保留分と tail の先頭エントリが偶然 1 つ一致するだけでは「含まれている」とはみなさず、保留分の turn 2 を失わないことを確認する。
  it('forwards parked turns when the tail only shares their first entry', async () => {
    // The tail begins after the slice, and only the slice's first entry
    // happens to equal the tail's first one. A single equal entry is not
    // proof of coverage: dropping the rest would lose the skipped turn.
    //
    // 日本語
    // tail は保留部分の後から始まり、保留部分の最初のエントリがたまたま tail の最初のエントリと等しいだけである。
    // 等しいエントリが 1 つあるだけでは含まれている証明にならない。残りを捨てると、スキップされたターンを失ってしまう。
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        { role: 'model', parts: [{ text: 'reply 2' }] },
        { role: 'user', parts: [{ text: 'turn 3' }] },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp', [
      { role: 'model', parts: [{ text: 'reply 2' }] },
      { role: 'user', parts: [{ text: 'turn 2' }] },
    ]);
    const texts = (forkedCall()?.extraHistory ?? []).flatMap((entry) =>
      (entry.parts ?? []).map((part) => part.text),
    );
    expect(texts).toContain('turn 2');
  });

  // 【補足】一致判定のキーにツール引数を含めていることの検証。同じ read_file でもパスが違えば別のターンとみなし、
  // 保留分にあるユーザーの指示（release/2.6 を対象にせよ）を落とさないことを確認する。
  it('does not treat two tool calls with the same name as the same turn', async () => {
    // Two `read_file` calls on different paths compare equal by name alone,
    // which would drop the parked instruction behind the unrelated call.
    // 日本語: 異なるパスに対する 2 つの `read_file` 呼び出しは名前だけだと等しく見え、無関係な呼び出しの後ろにある保留中の指示を落としてしまう。
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        {
          role: 'model',
          parts: [
            {
              functionCall: {
                name: 'read_file',
                args: { path: '/repo/OTHER.ts' },
              },
            },
          ],
        },
        { role: 'user', parts: [{ text: 'turn 4' }] },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp', [
      {
        role: 'model',
        parts: [
          { functionCall: { name: 'read_file', args: { path: '/repo/a.ts' } } },
        ],
      },
      {
        role: 'user',
        parts: [{ text: 'Remember: every release PR targets release/2.6.' }],
      },
    ]);
    const texts = (forkedCall()?.extraHistory ?? []).flatMap((entry) =>
      (entry.parts ?? []).map((part) => part.text),
    );
    expect(texts).toContain('Remember: every release PR targets release/2.6.');
  });

  // 【補足】サブエージェントに渡す設定（scopedConfig）の権限管理（PermissionManager）の検証。シェルツールは無効、
  // メモリルート外（/tmp/outside.md）への write_file は "ManagedAutoMemory(...)" という拒否ルールに一致して 'deny' になる。
  it('uses a scoped config that denies shell and outside writes', async () => {
    await extract([], { written: false });

    const permissionManager = forkedCall()?.config.getPermissionManager?.();
    expect(permissionManager).toBeDefined();
    expect(await permissionManager!.isToolEnabled(ToolNames.SHELL)).toBe(false);
    expect(
      permissionManager!.findMatchingDenyRule({
        toolName: ToolNames.WRITE_FILE,
        filePath: '/tmp/outside.md',
      }),
    ).toBe(
      'ManagedAutoMemory(write_file: only within /tmp/user-memory or /tmp/auto-memory)',
    );
    expect(
      await permissionManager!.evaluate({
        toolName: ToolNames.WRITE_FILE,
        filePath: '/tmp/outside.md',
      }),
    ).toBe('deny');
  });

  // 【補足】読み取りの制限の検証。メモリルート外（例: ~/.ssh/id_rsa）の read_file や grep は拒否され、
  // project / user の両メモリルート内の読み取りは許可されることを確認する（プロンプトインジェクションによる機密ファイル読み出しの防止）。
  it('confines the extraction agent reads to the managed memory roots', async () => {
    // The inherited history is untrusted free text, and this agent runs under
    // YOLO, so the task prompt's "do not inspect unrelated files" cannot be the
    // only thing standing between a prompt-injected instruction and
    // read_file/grep_search over the whole filesystem. Both sibling memory
    // agents pass restrictReadsToMemoryPaths for the same read-only-memory job.
    //
    // 日本語
    // 引き継いだ履歴は信頼できない自由記述のテキストであり、このエージェントは YOLO（承認なし）モードで動く。
    // そのため、タスクプロンプトの「無関係なファイルを調べるな」という指示だけを、プロンプトインジェクションされた命令と
    // ファイルシステム全体への read_file/grep_search の間の唯一の防壁にするわけにはいかない。
    // 兄弟の 2 つのメモリエージェントも、同じ読み取り専用メモリの仕事のために restrictReadsToMemoryPaths を渡している。
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      finalText: '',
      filesTouched: [],
    });

    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp');

    const call = vi.mocked(runForkedAgent).mock.calls[0]?.[0];
    const permissionManager = call?.config.getPermissionManager?.();
    expect(permissionManager).toBeDefined();
    expect(
      permissionManager!.findMatchingDenyRule({
        toolName: ToolNames.READ_FILE,
        filePath: '/home/dev/.ssh/id_rsa',
      }),
    ).toBe(
      'ManagedAutoMemory(read_file: only within /tmp/user-memory or /tmp/auto-memory)',
    );
    await expect(
      permissionManager!.evaluate({
        toolName: ToolNames.READ_FILE,
        filePath: '/home/dev/.ssh/id_rsa',
      }),
    ).resolves.toBe('deny');
    await expect(
      permissionManager!.evaluate({
        toolName: ToolNames.GREP,
        filePath: '/home/dev/.ssh',
      }),
    ).resolves.toBe('deny');
    // Reads inside either managed root stay allowed — that is the agent's job,
    // including the docs past the prompt's summary cap.
    // 日本語: どちらの管理ルート内の読み取りも許可されたまま。それがこのエージェントの仕事であり、プロンプトの要約上限を超えた文書の読み取りも含む。
    await expect(
      permissionManager!.evaluate({
        toolName: ToolNames.READ_FILE,
        filePath: '/tmp/auto-memory/user/prefs.md',
      }),
    ).resolves.toBe('allow');
    await expect(
      permissionManager!.evaluate({
        toolName: ToolNames.READ_FILE,
        filePath: '/tmp/user-memory/feedback/terse.md',
      }),
    ).resolves.toBe('allow');
  });

  // 【補足】ピン留めメモリ（各メモリルート直下の AUTO_MEMORY_PINNED_DIRNAME ディレクトリ。ユーザーが固定した内容）の保護の検証。
  // project / user 両ルート直下のピン留めディレクトリへの write_file / edit は 'deny'、通常のファイルは 'allow'。
  // ルート直下でない同名ディレクトリ（project/<pinned>/）や名前が前方一致するだけのディレクトリ（<pinned>-notes/）は
  // 保護対象外（'allow'）であることも確認し、判定がパスの区切りまで正確であることを示している。
  it('protects pinned memory in both managed-memory scopes', async () => {
    await extract([], { written: false });

    const permissionManager = forkedCall()?.config.getPermissionManager?.();
    expect(permissionManager).toBeDefined();
    const pinned = AUTO_MEMORY_PINNED_DIRNAME;
    const { WRITE_FILE, EDIT } = ToolNames;
    for (const [toolName, filePath, decision] of [
      [WRITE_FILE, `/tmp/auto-memory/${pinned}/architecture.md`, 'deny'],
      [EDIT, `/tmp/auto-memory/${pinned}/architecture.md`, 'deny'],
      [WRITE_FILE, `/tmp/user-memory/${pinned}/preferences.md`, 'deny'],
      [EDIT, `/tmp/user-memory/${pinned}/preferences.md`, 'deny'],
      [WRITE_FILE, '/tmp/auto-memory/project/ordinary.md', 'allow'],
      [EDIT, '/tmp/user-memory/user/ordinary.md', 'allow'],
      [WRITE_FILE, `/tmp/auto-memory/project/${pinned}/notes.md`, 'allow'],
      [EDIT, `/tmp/auto-memory/${pinned}-notes/notes.md`, 'allow'],
    ] as const) {
      await expect(
        permissionManager!.evaluate({ toolName, filePath }),
      ).resolves.toBe(decision);
    }
  });

  // 【補足】タスクプロンプトでも、ピン留めメモリは読んでよいが変更・削除してはならないこと、既存ファイルの更新を優先すること、
  // MEMORY.md は実行環境が再生成すること（エージェントが書く必要はない）を伝えていることを確認する。
  it('instructs the extraction agent to preserve pinned memory', async () => {
    await extract([], { written: false });

    const call = forkedCall();
    expect(call?.taskPrompt).toContain(
      `top-level \`${AUTO_MEMORY_PINNED_DIRNAME}/\` directory`,
    );
    expect(call?.taskPrompt).toContain(
      'You may read them to avoid duplicates, but never modify, overwrite, rename, merge into, or delete',
    );
    expect(call?.taskPrompt).toContain(
      'Prefer updating an existing writable memory file',
    );
    expect(call?.taskPrompt).toContain(
      'The runtime regenerates `MEMORY.md` after your writes.',
    );
  });

  // 【補足】インデックス（MEMORY.md）の保護オプションが抽出エージェントに渡され、MEMORY.md への書き込みが 'deny' になることを確認する。
  it('passes index protection only for the extraction agent', async () => {
    await extract([]);
    const permissionManager = forkedCall()?.config.getPermissionManager?.();
    await expect(
      permissionManager!.evaluate({
        toolName: ToolNames.WRITE_FILE,
        filePath: '/tmp/user-memory/MEMORY.md',
      }),
    ).resolves.toBe('deny');
  });

  // 【補足】タスクプロンプトの「このラン（実行）で使えるツール」の案内に、登録されていないツール（list_directory、
  // run_shell_command）を載せないことを確認する。使えないツールを案内すると、少ないターン数を無駄にするため。
  it('does not advertise unregistered tools to the extraction agent', async () => {
    await extract([], { written: false });

    const call = forkedCall();
    expect(call?.taskPrompt).toContain('Available tools in this run');
    // list_directory is disabled by default, so the prompt must not steer this
    // turn-budgeted background agent toward an unregistered tool.
    // 日本語: list_directory は既定で無効なので、ターン数の予算が限られたこのバックグラウンドエージェントを、登録されていないツールへ誘導してはならない。
    expect(call?.taskPrompt).not.toContain('list_directory');
    // Same for shell: it is no longer in this agent's `tools` list and the
    // scoped config denies it, so advertising it would burn one of the 5
    // turns on a call that cannot execute. The sibling dream agent does keep
    // shell (dreamAgentPlanner passes allowShell), so this stays per-agent.
    //
    // 日本語
    // シェルも同様: もうこのエージェントの `tools` 一覧に無く、スコープを絞った設定でも拒否されるので、それを案内すると
    // 実行できない呼び出しに 5 ターンのうち 1 つを浪費してしまう。兄弟の dream エージェントはシェルを持ったまま
    // （dreamAgentPlanner が allowShell を渡す）なので、この扱いはエージェントごとに異なる。
    expect(call?.taskPrompt).not.toContain('run_shell_command');
  });

  // 【補足】メインのターンが完了しておらず cache-safe params（直近の履歴等）が無い場合は、例外で失敗することを確認する。
  it('throws when getCacheSafeParams returns null', async () => {
    vi.mocked(getCacheSafeParams).mockReturnValue(null);
    await expect(
      runAutoMemoryExtractionByAgent(mockConfig, '/tmp'),
    ).rejects.toThrow('no cache-safe params');
  });

  // 【補足】フォークが最大ターン数到達（failed）やキャンセル（cancelled）で終わっても、それまでに成功した書き込み
  // （filesWritten にある project/arch.md）は結果に反映し、同時に failure.error に終了理由のメッセージを入れることを確認する。
  // filesTouched にあるだけで書き込みに成功していない user 側のファイルはスコープ更新に数えない。
  // テスト名の `$status` は it.each にオブジェクトを渡したときのプロパティ参照の書式。
  it.each([
    {
      status: 'failed' as const,
      terminateReason: 'MAX_TURNS',
      message: 'Agent stopped: maximum turns reached.',
    },
    {
      status: 'cancelled' as const,
      terminateReason: 'CANCELLED',
      message: 'Extraction agent did not complete successfully',
    },
  ])(
    'returns successful body writes when the fork is $status',
    async ({ status, terminateReason, message }) => {
      vi.mocked(runForkedAgent).mockResolvedValue({
        status,
        terminateReason,
        filesTouched: [
          '/tmp/auto-memory/project/arch.md',
          '/tmp/user-memory/feedback/prefs.md',
        ],
        filesWritten: ['/tmp/auto-memory/project/arch.md'],
      });

      const result = await runAutoMemoryExtractionByAgent(
        mockConfig,
        '/tmp/project',
      );
      expectScopes(result, ['project'], { project: true, user: false });
      expect(result.failure?.error).toEqual(new Error(message));
    },
  );

  // 【補足】MEMORY.md（インデックス）にだけ触れた実行は、その読み込みに成功した場合にだけツール活動（進捗）とみなし、
  // 触れただけ（読み込み失敗など）なら活動なしとすることを確認する。どちらでも更新トピックは空。
  it.each([false, true])(
    'counts an index-only run as progress only with a successful read (%s)',
    async (readIndex) => {
      const index = '/tmp/auto-memory/MEMORY.md';
      vi.mocked(runForkedAgent).mockResolvedValue({
        status: 'completed',
        filesTouched: [index],
        filesRead: readIndex ? [index] : [],
        filesWritten: [],
      });

      const result = await runAutoMemoryExtractionByAgent(mockConfig, '/tmp');
      expect(result.hasToolActivity).toBe(readIndex);
      expect(result.touchedTopics).toEqual([]);
    },
  );

  // 【補足】runForkedAgent 自体が例外（reject）で終わった場合、どのファイルを書いたかの記録が無いので、
  // failure.reconcileAll=true を返し、呼び出し元（extract.ts）に両スコープのインデックスをディスクから作り直させることを確認する。
  it('requests full reconciliation if the fork rejects without receipts', async () => {
    const error = new Error('model stream interrupted');
    vi.mocked(runForkedAgent).mockRejectedValue(error);

    const result = await runAutoMemoryExtractionByAgent(
      mockConfig,
      '/tmp/project',
    );
    expect(result.failure).toEqual({ error, reconcileAll: true });
  });

  // 【補足】メモリルート外のファイルパスはトピック判定から除外し、ルート内の先頭ディレクトリ名（project, reference）をトピックとすることを確認する。
  it('ignores non-memory file paths in filesTouched', async () => {
    const result = await extract([
      '/tmp/auto-memory/project/arch.md',
      '/tmp/auto-memory/reference/api.md',
      '/tmp/some/other/file.ts',
    ]);
    expectScopes(result, ['project', 'reference'], {
      project: true,
      user: false,
    });
    expect(result.touchedTopics).not.toContain('user');
  });

  // 【補足】ユーザーメモリルート配下への書き込みは user スコープとして扱い、project スコープを更新済みにしないことを確認する。
  it('attributes user-rooted writes to the user scope (not project)', async () => {
    const result = await extract([
      '/tmp/user-memory/user/role.md',
      '/tmp/user-memory/feedback/terse.md',
    ]);
    expectScopes(result, ['user', 'feedback'], { project: false, user: true });
  });

  // 【補足】ルートが Windows 形式（バックスラッシュ）で、報告パスがスラッシュ区切りでも project / user を正しく判定できることを確認する。
  // モックの戻り値は try/finally で必ず POSIX の既定値に戻す。
  it('classifies file paths when the root is backslash-native (Windows) but agent reports forward slashes', async () => {
    // Windows roots are backslash-separated (`C:\Users\foo\...\memory`) while
    // the agent's reported `filesTouched` commonly come back forward-slashed;
    // classification must still succeed, or user-scope writes silently fail
    // to rebuild the index on Windows.
    // Sticky mockReturnValue (not Once): production calls each helper twice
    // per extraction (prompt builder + touched-topics classifier). Restored
    // below to keep later tests on the suite's POSIX defaults.
    //
    // 日本語
    // Windows のルートはバックスラッシュ区切り（`C:\Users\foo\...\memory`）だが、エージェントが報告する `filesTouched` は
    // スラッシュ区切りで返ってくることが多い。それでも分類は成功しなければならず、そうでないと Windows では
    // ユーザースコープへの書き込みがあってもインデックスが黙って再構築されなくなる。
    // 一度きり（Once）ではなく持続する mockReturnValue を使う: 本番コードは 1 回の抽出で各ヘルパーを 2 回呼ぶ
    // （プロンプト構築と、更新トピックの分類）。後続のテストがこのスイートの POSIX の既定値で動くよう、下で元に戻す。
    vi.mocked(getAutoMemoryRoot).mockReturnValue(
      'C:\\Users\\foo\\.qwen\\projects\\proj\\memory',
    );
    vi.mocked(getUserAutoMemoryRoot).mockReturnValue(
      'C:\\Users\\foo\\.qwen\\memories',
    );

    try {
      const result = await extract([
        'C:/Users/foo/.qwen/projects/proj/memory/project/release.md',
        'C:/Users/foo/.qwen/memories/user/role.md',
      ]);
      expectScopes(result, ['project', 'user'], { project: true, user: true });
    } finally {
      vi.mocked(getAutoMemoryRoot).mockReturnValue('/tmp/auto-memory');
      vi.mocked(getUserAutoMemoryRoot).mockReturnValue('/tmp/user-memory');
    }
  });

  // 【補足】逆に、ルートが POSIX 形式で報告パスにバックスラッシュが混在していても判定できることを確認する。
  it('classifies file paths regardless of which separator the agent reported', async () => {
    // Mocked roots are POSIX (`/tmp/...`); on Windows hosts the agent's
    // filesTouched may use either separator, and the check must accept both.
    // 日本語: モックのルートは POSIX 形式（`/tmp/...`）。Windows ホストではエージェントの filesTouched がどちらの区切り文字も使いうるので、判定は両方を受け付けなければならない。
    const result = await extract([
      '/tmp/auto-memory\\project\\arch.md',
      '/tmp/user-memory\\user\\role.md',
    ]);
    expectScopes(result, ['project', 'user'], { project: true, user: true });
  });

  // 【補足】文字列の前方一致だけで判定すると、/tmp/auto-memory-other/ のような兄弟ディレクトリをルート内と誤認する。
  // ルートの末尾に区切り文字を付けて比較することで、どちらのスコープにも数えないことを確認する。
  it('rejects sibling directories that share a root prefix (no startsWith collision)', async () => {
    // /tmp/auto-memory-other/ shares the mocked root's string prefix but is a
    // different directory; the trailing-separator guard must keep it out of
    // both scopes.
    //
    // 日本語
    // /tmp/auto-memory-other/ はモックのルートと文字列の接頭部分を共有しているが別のディレクトリである。
    // 末尾の区切り文字によるガードで、どちらのスコープからも除外しなければならない。
    const result = await extract(
      ['/tmp/auto-memory-other/user/x.md', '/tmp/user-memory-backup/user/y.md'],
      { written: false },
    );
    expect(result.touchedTopics).toEqual([]);
    expect(result.touchedProjectScope).toBe(false);
    expect(result.touchedUserScope).toBe(false);
  });

  // 【補足】1 回の実行で両ルートに書き込んだ場合、両スコープとも更新済みとして報告されることを確認する。
  it('reports both scopes when the agent writes to both roots in one run', async () => {
    const result = await extract([
      '/tmp/user-memory/user/role.md',
      '/tmp/auto-memory/project/release.md',
    ]);
    expectScopes(result, ['user', 'project'], { project: true, user: true });
  });

  // 【補足】既存メモリのキーワード語彙（keywords）がタスクプロンプトの "## Existing keyword vocabulary" 節に載ることを確認する。
  // 既存の用語を再利用させることで、検索（recall）時のキーワードの表記揺れを減らす狙い【推測】。
  it('includes the existing keyword vocabulary in the agent task prompt', async () => {
    // The reuse-canonical-terms instruction is meaningless unless the
    // vocabulary snapshot actually reaches the task prompt.
    // 日本語: 「正規の用語を再利用せよ」という指示は、語彙のスナップショットが実際にタスクプロンプトに届かなければ意味がない。
    vi.mocked(scanAutoMemoryTopicDocuments).mockResolvedValue([
      {
        scope: 'project',
        type: 'project',
        filePath: '/tmp/auto-memory/project/conventions.md',
        relativePath: 'project/conventions.md',
        filename: 'conventions.md',
        title: 'Project conventions',
        description: 'Project conventions memory',
        category: 'project_introduction',
        keywords: ['terse responses', 'memory migration'],
        usageScenarios: [],
        body: 'Prefer terse responses.',
        mtimeMs: 1,
      },
    ]);
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      finalText: '',
      filesTouched: [],
      filesWritten: [],
    });

    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp');

    const taskPrompt = vi.mocked(runForkedAgent).mock.calls[0]?.[0].taskPrompt;
    expect(taskPrompt).toContain('## Existing keyword vocabulary');
    expect(taskPrompt).toContain('terse responses');
  });
});
