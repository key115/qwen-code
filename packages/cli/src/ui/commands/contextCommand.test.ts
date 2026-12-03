/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Content } from '@google/genai';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  buildAvailableSkillsReminder,
  buildMcpServerInstructionsReminderFromEntries,
  buildSkillLlmContent,
  DiscoveredMCPTool,
  estimateContextTextTokens,
  getBuiltInOutputStyle,
  getCoreSystemPrompt,
  resolveInteractionMode,
  ToolNames,
  resolveSlimmingConfig,
  Storage,
  wrapSystemReminder,
} from '@qwen-code/qwen-code-core';
import { AUTO_MEMORY_SNAPSHOT_METADATA } from '@qwen-code/qwen-code-core/memory/request-context.js';
import { ToolRegistry } from '@qwen-code/qwen-code-core/tools/tool-registry.js';
import { SearchMemoryTool } from '@qwen-code/qwen-code-core/tools/search-memory.js';
import { ManageMemoryTool } from '@qwen-code/qwen-code-core/tools/manage-memory.js';
import { t } from '../../i18n/index.js';
import type { ContextCategoryBreakdown } from '../types.js';
import {
  collectContextData,
  formatContextUsageText,
} from './contextCommand.js';

// 【補足】このファイルの役割: `/context` コマンド（contextCommand.ts）の集計ロジック
// collectContextData() と、テキスト整形 formatContextUsageText() の単体テスト。
// `/context` は「いまモデルに送っているリクエストのどこに何トークン使っているか」を
// カテゴリ別（システムプロンプト・組み込みツール・MCP ツール・指示ファイル・自動メモリ・
// スキル・起動時コンテキスト・会話メッセージ）に表示し、自動圧縮のしきい値と現在の段階
// （tier: safe / warn / auto / hard）も示す。
// 主な検証観点:
//   1. 合計トークン数はセッションごとのチャット（per-session）から読み、プロセス共有の
//      グローバル値（uiTelemetryService）を誤って使わないこと（serve デーモンでの混線防止）
//   2. 各トークンが「ちょうど 1 つのカテゴリ」に計上されること（Issue #12033 / #12235）。
//      特にスキル一覧・スキル本文・画像などが二重計上や計上漏れにならないこと
//   3. 実際の API リクエストと同じツール宣言・履歴を見て見積もること
//   4. メモリファイルの「開けるパス」の判定、拡張機能の名前表示、しきい値の段階分け
// Config はほぼ全メソッドを vi.fn() で置き換えた手作りのモックを使う。

// uiTelemetryService is consumed inside collectContextData via the
// re-export from core; mock it here so the function returns deterministic
// numbers without needing a real session. The mock fns live inside
// vi.hoisted so they are available when vi.mock's factory runs (vi.mock
// is hoisted above module-level const declarations).
//
// 日本語
// uiTelemetryService は collectContextData の内部で core からの再エクスポート経由で使われる。
// 実セッションなしでも決まった数値を返すよう、ここでモックしておく。モック関数は
// vi.hoisted の中で作る。vi.mock はモジュール先頭の const 宣言より前に巻き上げ（hoist）
// られるため、こうしないと vi.mock のファクトリ実行時にまだ関数が存在しないからである。
// 【補足】vi.mock(モジュール名, ファクトリ) は import されるモジュールを差し替える仕組み。
// importOriginal で本物を読み込み、`...original` で全エクスポートを引き継いだ上で
// uiTelemetryService だけをモックに上書きしている（部分モック）。
const { mockGetLastPromptTokenCount, mockGetLastCachedContentTokenCount } =
  vi.hoisted(() => ({
    mockGetLastPromptTokenCount: vi.fn().mockReturnValue(0),
    mockGetLastCachedContentTokenCount: vi.fn().mockReturnValue(0),
  }));

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...original,
    uiTelemetryService: {
      getLastPromptTokenCount: mockGetLastPromptTokenCount,
      getLastCachedContentTokenCount: mockGetLastCachedContentTokenCount,
    },
  };
});

// 【補足】collectContextData が呼ぶ Config のメソッドを一通り「空」の値で返すモックを作る。
// 既定ではツールなし・メモリなし・スキルなし・チャット未初期化（getLlmClient なし）の状態。
// 各テストでは `{ ...makeMockConfig(), 上書きしたいメソッド }` のようにスプレッド構文で
// 必要な部分だけ差し替えて使う。isSkillEnabled は vi.fn() ではなく実装付きにしてあり、
// getDisabledSkillNames() の差し替えに連動して判定が変わるようにしている。
function makeMockConfig(contextWindowSize = 32_000): Config {
  return {
    getModel: vi.fn().mockReturnValue('test-model'),
    getContentGeneratorConfig: vi.fn().mockReturnValue({
      contextWindowSize,
    }),
    getToolRegistry: vi.fn().mockReturnValue({
      getAllTools: vi.fn().mockReturnValue([]),
      getFunctionDeclarations: vi.fn().mockReturnValue([]),
      isDeferredAndHidden: vi.fn().mockReturnValue(false),
    }),
    getVisibleTools: vi.fn().mockReturnValue(new Set()),
    getUserMemory: vi.fn().mockReturnValue(''),
    getSystemPrompt: vi.fn().mockReturnValue(undefined),
    getOutputStyle: vi.fn().mockReturnValue(undefined),
    getCodeModeOnly: vi.fn().mockReturnValue(false),
    isTodoWriteEnabled: vi.fn().mockReturnValue(false),
    getAutoMemoryPrompt: vi.fn().mockReturnValue(''),
    getSkillManager: vi.fn().mockReturnValue({
      listSkills: vi.fn().mockResolvedValue([]),
    }),
    getDisabledSkillNames: vi.fn().mockReturnValue(new Set()),
    isSkillEnabled(this: Config, skill: { name: string }) {
      return !this.getDisabledSkillNames().has(skill.name.toLowerCase());
    },
    getChatCompression: vi.fn().mockReturnValue(undefined),
    getAutoCompactThreshold: vi.fn(),
    getExperimentalZedIntegration: vi.fn().mockReturnValue(false),
    isInteractive: vi.fn().mockReturnValue(true),
    getWorkingDir: vi.fn().mockReturnValue(process.cwd()),
    storage: { getProjectRoot: vi.fn().mockReturnValue(process.cwd()) },
  } as unknown as Config;
}

describe('collectContextData (contextCommand)', () => {
  let getFunctionDeclarationsSpy: ReturnType<typeof vi.fn>;
  let mockConfig: Config;

  // 【補足】各テスト前にグローバル（uiTelemetryService）のモック値を 0 に戻し、
  // getFunctionDeclarations の呼び出し方を確認するためのスパイ付き Config を作り直す。
  beforeEach(() => {
    mockGetLastPromptTokenCount.mockReturnValue(0);
    mockGetLastCachedContentTokenCount.mockReturnValue(0);
    getFunctionDeclarationsSpy = vi.fn().mockReturnValue([]);
    mockConfig = {
      getModel: vi.fn().mockReturnValue('test-model'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        contextWindowSize: 32_000,
      }),
      getToolRegistry: vi.fn().mockReturnValue({
        getAllTools: vi.fn().mockReturnValue([]),
        getFunctionDeclarations: getFunctionDeclarationsSpy,
        isDeferredAndHidden: vi.fn().mockReturnValue(false),
      }),
      getVisibleTools: vi.fn().mockReturnValue(new Set()),
      getUserMemory: vi.fn().mockReturnValue(''),
      getSystemPrompt: vi.fn().mockReturnValue(undefined),
      getOutputStyle: vi.fn().mockReturnValue(undefined),
      getCodeModeOnly: vi.fn().mockReturnValue(false),
      isTodoWriteEnabled: vi.fn().mockReturnValue(false),
      getAutoMemoryPrompt: vi.fn().mockReturnValue(''),
      getSkillManager: vi.fn().mockReturnValue({
        listSkills: vi.fn().mockResolvedValue([]),
      }),
      getDisabledSkillNames: vi.fn().mockReturnValue(new Set()),
      isSkillEnabled(this: Config, skill: { name: string }) {
        return !this.getDisabledSkillNames().has(skill.name.toLowerCase());
      },
      getChatCompression: vi.fn().mockReturnValue(undefined),
      getAutoCompactThreshold: vi.fn(),
      getExperimentalZedIntegration: vi.fn().mockReturnValue(false),
      isInteractive: vi.fn().mockReturnValue(true),
      getWorkingDir: vi.fn().mockReturnValue(process.cwd()),
      storage: { getProjectRoot: vi.fn().mockReturnValue(process.cwd()) },
    } as unknown as Config;
  });

  it('exposes the absolute path of real memory files but not synthetic aggregates', async () => {
    const config = {
      ...makeMockConfig(200_000),
      getWorkingDir: vi.fn().mockReturnValue('/workspace'),
      storage: { getProjectRoot: vi.fn().mockReturnValue('/workspace') },
      getUserMemory: vi
        .fn()
        .mockReturnValue(
          '--- Context from: AGENTS.md ---\nproject rules\n--- End of Context from: AGENTS.md ---',
        ),
      getAutoMemoryPrompt: vi.fn().mockReturnValue('auto memory catalog'),
    } as unknown as Config;

    const data = await collectContextData(config, true);

    // Real instruction files carry an absolute path; the auto-memory
    // aggregate is synthetic and must not.
    // 実在する指示ファイル（AGENTS.md 等）には絶対パスが付くが、自動メモリ（auto memory）の
    // 集約行は合成された行なので付けてはならない。
    // 【補足】absolutePath があると UI でクリックしてファイルを開ける。実体の無い行に
    // パスを付けると「開けないリンク」になってしまう。
    const agents = data.instructionFiles?.find(
      (file) => file.path === 'AGENTS.md',
    );
    expect(agents?.absolutePath).toBe(path.resolve('/workspace', 'AGENTS.md'));
    const autoMemory = data.memoryFiles.find(
      (file) => file.path === t('auto memory'),
    );
    expect(autoMemory).toBeDefined();
    expect(autoMemory?.absolutePath).toBeUndefined();
  });

  it('gates openable paths on the admission root, not the live working dir', async () => {
    // A session that cd'd into a subdirectory keeps its admission root. The
    // gate must key on that root (the same one the client resolves the owner
    // from), so the root's own AGENTS.md stays openable even though it is
    // above the live cwd, while files outside the admission root (an
    // unrelated directory, an installed extension) stay non-interactive.
    //
    // 日本語
    // サブディレクトリに cd したセッションでも、受け入れルート（admission root = セッション開始時の
    // プロジェクトルート）は変わらない。開けるかどうかの判定は、クライアントが所有者を解決する
    // のと同じそのルートを基準にしなければならない。そうすれば、ルート直下の AGENTS.md は現在の
    // cwd より上にあっても開けたままになり、受け入れルートの外のファイル（無関係なディレクトリや
    // インストール済み拡張機能）はクリック不可のままになる。
    // 【補足】期待値: 5 行のうち開けるのはグローバル QWEN.md・ルートの AGENTS.md・サブディレクトリの
    // AGENTS.md の 3 つ、/tmp/outside と拡張機能の 2 つは absolutePath なし。
    // marker() は getUserMemory() が返す「--- Context from: <相対パス> ---」形式の区切りを作る。
    const admissionRoot = '/workspace/repo';
    const workingDir = '/workspace/repo/sub';
    const globalMemory = path.join(Storage.getGlobalQwenDir(), 'QWEN.md');
    const rootFile = path.join(admissionRoot, 'AGENTS.md');
    const subdirFile = path.join(workingDir, 'AGENTS.md');
    const outsideFile = '/tmp/outside/AGENTS.md';
    const extensionFile = '/opt/extensions/foo/AGENTS.md';
    const marker = (absolute: string) => {
      const relative = path.relative(workingDir, absolute);
      return `--- Context from: ${relative} ---\nbody\n--- End of Context from: ${relative} ---`;
    };
    const config = {
      ...makeMockConfig(200_000),
      getWorkingDir: vi.fn().mockReturnValue(workingDir),
      storage: { getProjectRoot: vi.fn().mockReturnValue(admissionRoot) },
      getUserMemory: vi
        .fn()
        .mockReturnValue(
          [globalMemory, rootFile, subdirFile, outsideFile, extensionFile]
            .map(marker)
            .join('\n\n'),
        ),
    } as unknown as Config;

    const data = await collectContextData(config, true);
    const rows = data.instructionFiles ?? [];
    expect(rows).toHaveLength(5);
    const openPaths = rows
      .map((file) => file.absolutePath)
      .filter((value): value is string => value !== undefined);
    expect(new Set(openPaths)).toEqual(
      new Set([globalMemory, rootFile, subdirFile]),
    );
    // The admission root's own file is openable after cd into a subdirectory.
    // サブディレクトリに cd した後でも、受け入れルート自身のファイルは開ける。
    expect(
      rows.find((file) => file.absolutePath === rootFile)?.absolutePath,
    ).toBe(rootFile);
    expect(rows.filter((file) => file.absolutePath === undefined)).toHaveLength(
      2,
    );
  });

  it('keeps the global memory row openable when QWEN_HOME has a trailing separator', async () => {
    // getGlobalQwenDir() returns an absolute QWEN_HOME verbatim, so a trailing
    // separator must not defeat the exact-directory match against dirname().
    // getGlobalQwenDir() は絶対パスの QWEN_HOME をそのまま返すので、末尾の区切り文字
    // （"/srv/qwen/" の最後の "/"）があっても dirname() との完全一致判定が失敗してはならない。
    // 【補足】環境変数を書き換えるテストなので、try/finally で必ず元の値に戻し、
    // 他のテストへの影響を防いでいる。
    const previousHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = '/srv/qwen/';
    try {
      const workingDir = '/workspace';
      const globalMemory = path.join('/srv/qwen/', 'QWEN.md');
      const relative = path.relative(workingDir, globalMemory);
      const config = {
        ...makeMockConfig(200_000),
        getWorkingDir: vi.fn().mockReturnValue(workingDir),
        storage: { getProjectRoot: vi.fn().mockReturnValue(workingDir) },
        getUserMemory: vi
          .fn()
          .mockReturnValue(
            `--- Context from: ${relative} ---\nbody\n--- End of Context from: ${relative} ---`,
          ),
      } as unknown as Config;

      const data = await collectContextData(config, true);
      const globalRow = (data.instructionFiles ?? []).find(
        (file) => file.absolutePath === globalMemory,
      );
      expect(globalRow?.absolutePath).toBe(globalMemory);
    } finally {
      if (previousHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousHome;
    }
  });

  it('queries getFunctionDeclarations with no args, matching the actual API request', async () => {
    // /context should reflect what's actually sent to the model. Deferred
    // tools (MCP tools default to shouldDefer=true) are excluded from the
    // prompt unless session setup has revealed them — see
    // client.ts which calls getFunctionDeclarations() with no options.
    // Pinning the call here keeps the /context token estimate aligned with
    // the real request, instead of overcounting by the full MCP tool pool.
    //
    // 日本語
    // /context はモデルに実際に送られる内容を反映すべきである。遅延ツール（deferred tools。
    // MCP ツールは既定で shouldDefer=true）は、セッション設定で公開（reveal）されない限り
    // プロンプトから除外される。client.ts は getFunctionDeclarations() を引数なしで呼んでいる。
    // ここで呼び出し方を固定することで、/context のトークン見積もりを実際のリクエストと揃え、
    // MCP ツール全体を数えて過大に見積もるのを防ぐ。
    await collectContextData(mockConfig, false);

    expect(getFunctionDeclarationsSpy).toHaveBeenCalledTimes(1);
    expect(getFunctionDeclarationsSpy).toHaveBeenCalledWith();
  });

  // 【補足】メモリ検索モード（recall mode）ごとに、実際に宣言されるメモリツールだけが
  // 組み込みツール欄に出ること。本物の ToolRegistry に SearchMemoryTool / ManageMemoryTool を
  // 登録して確かめる。structured モードでは 2 ツールが宣言されトークン数 > 0、legacy モードでは
  // 宣言されないので一覧にも出ない。`as const` は配列要素をリテラル型（'legacy' | 'structured'）
  // として扱わせる指定。
  it.each(['legacy', 'structured'] as const)(
    'reports only declared memory tools in %s recall mode',
    async (mode) => {
      const config = Object.assign(makeMockConfig(), {
        getMemoryRecallMode: () => mode,
        getMcpTransportPool: () => undefined,
        getDisabledTools: () => new Set<string>(),
      });
      const registry = new ToolRegistry(config);
      vi.mocked(config.getToolRegistry).mockReturnValue(registry);
      registry.registerTool(new SearchMemoryTool(config));
      registry.registerTool(new ManageMemoryTool(config));

      const data = await collectContextData(config, true);

      expect(data.builtinTools.map((tool) => tool.name).sort()).toEqual(
        mode === 'structured' ? ['manage_memory', 'search_memory'] : [],
      );
      if (mode === 'structured') {
        expect(data.builtinTools.every((tool) => tool.tokens > 0)).toBe(true);
      }
    },
  );

  // 【補足】レジストリに登録されていても、関数宣言（getFunctionDeclarations）に含まれない
  // ツール（条件付きで隠される propose_goal や、ブロックされたツール）は内訳に出さないこと。
  // モデルに送られないツールを数えると内訳の合計が実際より大きくなるため。
  it.each(['propose_goal', 'blocked_tool'])(
    'omits a registered %s absent from the declarations',
    async (name) => {
      const config = makeMockConfig();
      vi.mocked(config.getToolRegistry().getAllTools).mockReturnValue([
        { name, schema: { name, description: 'Hidden tool' } },
      ] as ReturnType<ToolRegistry['getAllTools']>);

      const data = await collectContextData(config, true);

      expect(data.builtinTools).toEqual([]);
      expect(data.mcpTools).toEqual([]);
    },
  );

  it('reads the per-session chat token count, not the process-global singleton (#5763)', async () => {
    // uiTelemetryService is a module-level singleton shared by every session
    // in a `serve` daemon. Reading it here would report whichever session most
    // recently completed a turn. The active chat carries the correct
    // per-session value and must win.
    //
    // 日本語
    // uiTelemetryService はモジュールレベルのシングルトンで、`serve` デーモン内の全セッションで
    // 共有される。ここでそれを読むと、直近にターンを終えた「別の」セッションの値を報告してしまう。
    // アクティブなチャットが正しいセッション単位の値を持っているので、そちらを優先しなければならない。
    mockGetLastPromptTokenCount.mockReturnValue(999_000); // wrong session's global value （別セッションのグローバル値）
    const getLastPromptTokenCount = vi.fn().mockReturnValue(50_000);
    const isLastPromptTokenCountEstimated = vi.fn().mockReturnValue(false);
    const config = {
      ...makeMockConfig(200_000),
      getLlmClient: vi.fn().mockReturnValue({
        isInitialized: vi.fn().mockReturnValue(true),
        getChat: vi.fn().mockReturnValue({
          getLastPromptTokenCount,
          isLastPromptTokenCountEstimated,
        }),
      }),
    } as unknown as Config;

    const data = await collectContextData(config, false);

    expect(getLastPromptTokenCount).toHaveBeenCalled();
    expect(data.totalTokens).toBe(50_000);
    // 50K < warn(150K); if the 999K global had leaked through it would be `hard`.
    // 50K は warn しきい値（約 150K）未満なので safe。もし 999K のグローバル値が漏れていれば `hard` になる。
    expect(data.breakdown.currentTier).toBe('safe');
  });

  it('reads the per-session cached-content count, not the process-global singleton (#12047)', async () => {
    // Same daemon cross-talk as #5763, but for the cached-prefix annotation.
    // #5763 と同じデーモン内の混線問題だが、こちらはキャッシュ済みプレフィックス
    // （プロンプトキャッシュに当たったトークン数）の表示についての検証。
    mockGetLastPromptTokenCount.mockReturnValue(999_000);
    mockGetLastCachedContentTokenCount.mockReturnValue(64_653); // foreign session （別セッションの値）
    const getLastPromptTokenCount = vi.fn().mockReturnValue(65_267);
    const getLastCachedContentTokenCount = vi.fn().mockReturnValue(1_000);
    const isLastPromptTokenCountEstimated = vi.fn().mockReturnValue(false);
    const config = {
      ...makeMockConfig(200_000),
      getLlmClient: vi.fn().mockReturnValue({
        isInitialized: vi.fn().mockReturnValue(true),
        getChat: vi.fn().mockReturnValue({
          getLastPromptTokenCount,
          getLastCachedContentTokenCount,
          isLastPromptTokenCountEstimated,
        }),
      }),
    } as unknown as Config;

    const data = await collectContextData(config, true);

    expect(getLastCachedContentTokenCount).toHaveBeenCalled();
    expect(data.totalTokens).toBe(65_267);
    expect(data.breakdown.cachedTokens).toBe(1_000);
  });

  // 【補足】ウィンドウサイズの表示単位の境界値テスト。100 万以上は "m"、それ未満は "k" で表示し、
  // 999_950 は小数 1 桁に丸めると 1000.0k になるため "1.0m" に繰り上げて表示すること。
  it('shows a million-token context window in millions', async () => {
    const text = async (window: number) =>
      formatContextUsageText(
        await collectContextData(makeMockConfig(window), false),
      );

    expect(await text(2_000_000)).toContain('Context window: 2.0m tokens');
    expect(await text(1_000_000)).toContain('Context window: 1.0m tokens');
    expect(await text(999_950)).toContain('Context window: 1.0m tokens');
    expect(await text(999_949)).toContain('Context window: 999.9k tokens');
  });

  it('keeps a zero per-session cached count instead of the foreign global (#12047)', async () => {
    // Pins ?? vs || on the per-session preference: a chat that reports 0 must
    // not fall through to the process-global singleton.
    // セッション単位の値の優先に `??` を使う（`||` ではない）ことを固定する。チャットが 0 を
    // 報告したら、プロセス共有のシングルトン値へフォールバックしてはならない。
    // 【補足】`a || b` は a が 0 や '' でも b を使うが、`a ?? b` は a が null/undefined の時だけ b を使う。
    mockGetLastPromptTokenCount.mockReturnValue(999_000);
    mockGetLastCachedContentTokenCount.mockReturnValue(64_653); // foreign （別セッションの値）
    const getLastPromptTokenCount = vi.fn().mockReturnValue(65_267);
    const getLastCachedContentTokenCount = vi.fn().mockReturnValue(0);
    const isLastPromptTokenCountEstimated = vi.fn().mockReturnValue(false);
    const config = {
      ...makeMockConfig(200_000),
      getLlmClient: vi.fn().mockReturnValue({
        isInitialized: vi.fn().mockReturnValue(true),
        getChat: vi.fn().mockReturnValue({
          getLastPromptTokenCount,
          getLastCachedContentTokenCount,
          isLastPromptTokenCountEstimated,
        }),
      }),
    } as unknown as Config;

    const data = await collectContextData(config, true);

    expect(getLastCachedContentTokenCount).toHaveBeenCalled();
    expect(data.totalTokens).toBe(65_267);
    expect(data.breakdown.cachedTokens).toBe(0);
    // A session with no cache hit must not grow a `Cached prefix 0 tokens`
    // row under `Used` in the text renderer (forwarded to ACP clients as
    // `formattedText`). `totalTokens` is nonzero here, which is what makes
    // this witness the `> 0` guard rather than the `hasTokenCount` gate.
    // キャッシュに当たらなかったセッションで、テキスト表示の `Used` の下に
    // `Cached prefix 0 tokens` という行を出してはならない（このテキストは ACP クライアントに
    // `formattedText` として転送される）。ここでは `totalTokens` が 0 でないので、この検証は
    // `hasTokenCount` 判定ではなく `> 0` の判定を確かめていることになる。
    expect(formatContextUsageText(data)).not.toContain('Cached prefix');
  });

  it('reads the history through the shallow reader, not a deep clone', async () => {
    const history: Content[] = [{ role: 'user', parts: [{ text: 'hi' }] }];
    const getHistoryShallow = vi.fn().mockReturnValue(history);
    const getHistory = vi.fn().mockReturnValue(history);
    const config = {
      ...makeMockConfig(200_000),
      getLlmClient: vi.fn().mockReturnValue({
        isInitialized: vi.fn().mockReturnValue(true),
        getChat: vi.fn().mockReturnValue({
          getLastPromptTokenCount: vi.fn().mockReturnValue(0),
          isLastPromptTokenCountEstimated: vi.fn().mockReturnValue(false),
          getHistoryShallow,
          getHistory,
        }),
      }),
    } as unknown as Config;

    await collectContextData(config, false);

    // `getHistory()` is `structuredClone(this.history)` — a full deep copy of
    // every base64 payload for a caller that only reads. The shallow reader
    // shares leaves, and must be called with no `curated` flag: curation merges
    // the prelude into the first user prompt and would defeat
    // `getStartupContextLength`.
    //
    // 日本語
    // `getHistory()` は `structuredClone(this.history)`、つまり読むだけの呼び出し元のために
    // base64 データ（画像など）を含む全要素を深いコピーする重い処理である。浅い読み取り
    // （getHistoryShallow）は末端のオブジェクトを共有するので軽い。また `curated` フラグなしで
    // 呼ぶ必要がある。curated にすると先頭の前置き（prelude）が最初のユーザープロンプトに
    // マージされ、`getStartupContextLength`（起動時コンテキストの長さ判定）が機能しなくなる。
    expect(getHistoryShallow).toHaveBeenCalledWith();
    expect(getHistory).not.toHaveBeenCalled();
  });

  // 【補足】Issue #12033「カテゴリの同一性」: リクエスト中の各トークンが、ちょうど 1 つの
  // カテゴリにだけ計上（bill）されることを検証するテスト群。二重計上や、どこにも属さない
  // 「unattributed（帰属不明）」行に漏れるのを防ぐ。以下は共通のフィクスチャ（テスト用データ）:
  //   - skillEntry / listingReminder: スキル一覧を載せた <system-reminder>（skills に計上されるべき）
  //   - environmentReminder: 作業ディレクトリ・日付などの環境情報（startupContext に計上されるべき）
  //   - prelude: 会話の先頭に入る前置きのユーザーメッセージ（上の 2 つを含む）
  //   - conversation: 普通の会話 2 件（messages に計上されるべき）
  describe('category identity (#12033)', () => {
    const skillEntry =
      '<skill>\n<name>\nreport-builder\n</name>\n<description>\nBuild reports (project)\n</description>\n<location>\nproject\n</location>\n</skill>';
    const listingReminder = wrapSystemReminder(
      `The following skills are available for use with the Skill tool.\n\n<available_skills>\n${skillEntry}\n</available_skills>`,
    );
    const environmentReminder = wrapSystemReminder(
      'Working directory: /work. Today is 2026-09-18.',
    );
    const prelude: Content = {
      role: 'user',
      parts: [{ text: listingReminder }, { text: environmentReminder }],
    };
    // 400 + 800 ASCII chars → 100 + 200 tokens.
    // ASCII 400 文字 + 800 文字 → 100 + 200 トークン（ASCII は約 4 文字 = 1 トークンで見積もる）。
    const conversation: Content[] = [
      { role: 'user', parts: [{ text: 'a'.repeat(400) }] },
      { role: 'model', parts: [{ text: 'b'.repeat(800) }] },
    ];

    // 【補足】skill ツールの実行結果（functionResponse）を模した履歴エントリを作るヘルパー。
    const skillResponse = (output: string): Content =>
      ({
        role: 'user',
        parts: [{ functionResponse: { name: 'skill', response: { output } } }],
      }) as unknown as Content;

    // A `skill` tool whose tracking is intact, i.e. the shape the live registry
    // has once a body has been loaded. Names use the same exact spelling as
    // `listSkills()`, while bodies retain the bytes injected into the history.
    //
    // 日本語
    // 追跡（tracking）が正常な `skill` ツール。つまり、本文が一度ロードされた後に実際の
    // レジストリが持つ形。名前は `listSkills()` と完全に同じ綴りを使い、本文は履歴に注入された
    // バイト列そのものを保持する。
    // 【補足】getLoadedSkillContentNames() は「履歴に注入した本文 → スキル名」の Map を返す。
    // collectContextData はこれを使って、履歴中のスキル本文を messages ではなく skills に計上する。
    // skillToolDouble の「double」はテストダブル（本物の代役オブジェクト）の意味。
    const skillToolSchema = {
      name: 'skill',
      description: 'Load a skill by name',
      parameters: {
        type: 'OBJECT',
        properties: { skill: { type: 'STRING' } },
      },
    };
    const skillToolDouble = {
      name: 'skill',
      schema: skillToolSchema,
      getLoadedSkillContentNames: () =>
        new Map([[trackedBody, 'report-builder']]),
    };
    const skillBody = 'Report builder instructions.\n'.repeat(140);
    const trackedBody = buildSkillLlmContent(
      '/skills/report-builder',
      skillBody,
    );
    const trackedSkillList = [
      {
        name: 'report-builder',
        description: 'Build reports',
        level: 'project',
        filePath: '/skills/report-builder/SKILL.md',
        body: skillBody,
      },
    ];

    // 【補足】チャットが初期化済みのセッションを模した Config を作るヘルパー。
    // total = API が報告した直近プロンプトのトークン数（0 なら「API の値なし」扱い）、
    // cached = キャッシュに当たったトークン数、history = 会話履歴。
    // tools を渡すとツールレジストリも差し替える。
    function makeChatConfig(options: {
      total: number;
      cached?: number;
      history: Content[];
      /** True when the count came from core's estimator, not the provider. （件数がプロバイダーではなく core の推定器による値なら true） */
      estimated?: boolean;
      /** Registry contents; a `skill` double turns on loaded-body tracking. （レジストリの中身。`skill` のテストダブルを入れるとロード済み本文の追跡が有効になる） */
      tools?: unknown[];
      /**
       * What getFunctionDeclarations() returns. Defaults to the schemas of
       * `tools`. Pass `declared` explicitly for tools that are registered but
       * hidden from the model, or declarations generated from their schemas.
       *
       * 日本語
       * getFunctionDeclarations() が返すもの。既定は `tools` の各スキーマ。
       * 登録されているがモデルには隠されているツールや、スキーマから生成された宣言を
       * 使う場合は `declared` を明示的に渡す。
       */
      declared?: unknown[];
      /** Overrides the default one-skill list. （既定の 1 スキルだけのリストを上書きする） */
      skillList?: unknown[];
    }): Config {
      const skillList = options.skillList ?? [
        {
          name: 'report-builder',
          description: 'Build reports',
          level: 'project',
          filePath: '/skills/report-builder/SKILL.md',
        },
      ];
      return {
        ...makeMockConfig(200_000),
        ...(options.tools
          ? {
              getToolRegistry: vi.fn().mockReturnValue({
                getAllTools: vi.fn().mockReturnValue(options.tools),
                getFunctionDeclarations: vi
                  .fn()
                  .mockReturnValue(
                    options.declared ??
                      options.tools.map(
                        (tool) => (tool as { schema: unknown }).schema,
                      ),
                  ),
                isDeferredAndHidden: vi.fn().mockReturnValue(false),
              }),
            }
          : {}),
        getSkillManager: vi.fn().mockReturnValue({
          listSkills: vi.fn().mockResolvedValue(skillList),
        }),
        getLlmClient: vi.fn().mockReturnValue({
          isInitialized: vi.fn().mockReturnValue(true),
          getChat: vi.fn().mockReturnValue({
            getLastPromptTokenCount: vi.fn().mockReturnValue(options.total),
            getLastCachedContentTokenCount: vi
              .fn()
              .mockReturnValue(options.cached ?? 0),
            isLastPromptTokenCountEstimated: vi
              .fn()
              .mockReturnValue(options.estimated ?? false),
            getHistory: vi.fn().mockReturnValue(options.history),
          }),
        }),
      } as unknown as Config;
    }

    // 【補足】指示ファイル（QWEN.md）と自動メモリ（auto memory のポリシー文）が別々の
    // カテゴリで計上されることを、合計値 0 / 1 / 100_000 の 3 パターンで検証する。
    //   - 各カテゴリのトークン数は合計値に関係なく独立に見積もられる
    //   - 空き容量（freeSpace）は、API の合計があればそれ、無ければ（0）各行の合計から計算する
    //   - detail=false（第 2 引数）の要約表示でも内訳は同じで、ファイル一覧だけが空になる
    //   - テキスト表示に旧来の「Memory files」見出しが出ない
    it.each([0, 1, 100_000])(
      'separates instruction and auto-memory accounting at total %s',
      async (total) => {
        const config = makeChatConfig({ total, history: [] });
        const instructions = 'Project instructions. '.repeat(100);
        const policy = 'Automatic memory policy. '.repeat(50);
        Object.assign(config, {
          getUserMemory: () =>
            '--- Context from: QWEN.md ---\n' +
            instructions +
            '\n--- End of Context from: QWEN.md ---',
          getAutoMemoryPrompt: () => policy,
          getAutoMemoryContext: () => '',
        });
        const data = await collectContextData(config, true);
        expect(data.instructionFiles?.map((file) => file.path)).toEqual([
          'QWEN.md',
        ]);
        expect(data.memoryFiles.map((file) => file.path)).toEqual([
          t('auto memory'),
        ]);
        expect(data.breakdown.instructionFiles).toBe(
          estimateContextTextTokens(instructions + '\n'),
        );
        expect(data.breakdown.memoryFiles).toBe(
          estimateContextTextTokens(policy),
        );
        expect(data.breakdown.messages).toBe(0);
        if (total) {
          expect(data.breakdown.freeSpace).toBe(
            data.contextWindowSize - total - data.breakdown.autocompactBuffer,
          );
        } else {
          expect(data.breakdown.freeSpace).toBe(
            data.contextWindowSize -
              sumRows(data.breakdown) -
              data.breakdown.autocompactBuffer,
          );
        }
        const summary = await collectContextData(config, false);
        expect(summary.breakdown).toEqual(data.breakdown);
        expect(summary.instructionFiles).toEqual([]);
        expect(summary.memoryFiles).toEqual([]);
        const text = formatContextUsageText(data);
        expect(text).toContain('**Instruction files**');
        expect(text).toContain('**Auto memory**');
        expect(formatContextUsageText(summary)).toMatch(
          /Instruction files\s+\S+ tokens/,
        );
        expect(formatContextUsageText(summary)).toMatch(
          /Auto memory\s+\S+ tokens/,
        );
        expect(text).not.toContain('Memory files');
      },
    );

    // 【補足】各行の見積もり合計が API の合計（1000）を上回っても、指示ファイルと自動メモリの
    // 値を合計に合わせて縮小せず、そのまま表示すること。また unattributed 行も作らないこと。
    // 見積もりと実測は尺度が違うので、無理に辻褄を合わせると各行が不正確になるため。
    it('preserves instruction and auto-memory estimates above the provider total', async () => {
      const sources = {
        getUserMemory: () =>
          '--- Context from: QWEN.md ---\n' +
          'Project instructions. '.repeat(100) +
          '\n--- End of Context from: QWEN.md ---',
        getAutoMemoryPrompt: () => 'Automatic memory policy. '.repeat(50),
        getAutoMemoryContext: () => '',
      };
      const collect = (total: number) =>
        collectContextData(
          Object.assign(makeChatConfig({ total, history: [] }), sources),
          true,
        );
      const raw = await collect(0);
      const total = 1000;
      expect(sumRows(raw.breakdown)).toBeGreaterThan(total);
      const data = await collect(total);

      for (const category of ['instructionFiles', 'memoryFiles'] as const) {
        expect(raw.breakdown[category]).toBeGreaterThan(0);
        expect(data.breakdown[category]).toBe(raw.breakdown[category]);
        expect(data[category]).toEqual(raw[category]);
      }
      expect(data.breakdown).not.toHaveProperty('unattributed');
      expect(data.breakdown.messages).toBe(0);
    });

    // 【補足】内訳の全カテゴリ行（freeSpace・バッファを除く）を合計するヘルパー。
    // API の合計が無いときの「使用量」の期待値計算に使う。
    function sumRows(breakdown: ContextCategoryBreakdown): number {
      return (
        breakdown.systemPrompt +
        breakdown.builtinTools +
        breakdown.mcpTools +
        (breakdown.instructionFiles ?? 0) +
        breakdown.memoryFiles +
        breakdown.skills +
        (breakdown.startupContext ?? 0) +
        breakdown.messages
      );
    }

    // 【補足】自動メモリのカタログ（記憶一覧）のスナップショットが履歴に残っている場合の計上テスト。
    // カタログは履歴中のユーザーメッセージに AUTO_MEMORY_SNAPSHOT_METADATA 付きのパートとして
    // 埋め込まれ、さらに次のリクエストで送る「現在のカタログ（current）」もある。
    // 各ケースの意味:
    //   - retained: 履歴に残っているスナップショットのバージョン列
    //   - current : 次に送る予定のカタログ（'' なら送らない＝抑止）
    //   - billed  : memoryFiles に計上されるべきスナップショットの並び
    //   - summary : 圧縮後の要約（<state_snapshot>）が履歴先頭にあるケース
    // 期待される規則: メタデータ付きのパートだけをメモリとして 1 回ずつ計上し、
    // ユーザーが引用しただけのカタログ文（quotedCatalog）は messages に計上する。
    // また計上処理で履歴オブジェクトを書き換えない（before と同一、要素の参照も同一）こと。
    // `$name` はテスト名にオブジェクトの name プロパティを埋め込む vitest の記法。
    it.each([
      {
        name: 'unchanged retained catalogs',
        retained: ['old', 'new'],
        current: 'new',
        billed: ['old', 'new'],
        total: 0,
      },
      {
        name: 'changed pending catalog',
        retained: ['old'],
        current: 'new',
        billed: ['old', 'new'],
        total: 0,
      },
      {
        name: 'compacted history without snapshots',
        summary:
          '<state_snapshot>Earlier user work is complete.</state_snapshot>',
        retained: [],
        current: 'new',
        billed: ['new'],
        total: 0,
      },
      {
        name: 'suppressed retained catalogs',
        retained: ['old', 'new'],
        current: '',
        billed: [],
        total: 0,
      },
      {
        name: 'a pending version seen before the latest retained version',
        retained: ['new', 'old'],
        current: 'new',
        billed: ['new', 'old', 'new'],
        total: 0,
      },
      {
        name: 'provider-reported total',
        retained: ['old', 'new'],
        current: 'new',
        billed: ['old', 'new'],
        total: 40_000,
      },
    ])(
      'accounts for memory snapshots once: $name',
      async ({ retained, current, billed, total, summary }) => {
        const catalog = (version: string) =>
          `${version} catalog entry\n`.repeat(version === 'old' ? 17 : 40);
        const snapshotText = (version: string) =>
          'Current memory catalog (full snapshot; supersedes all earlier memory catalogs):\n' +
          catalog(version);
        const policy = 'Stable auto-memory policy.';
        const realUser = {
          text: 'Please inspect my actual request.',
          partMetadata: { user_note: true },
        };
        const reply = 'I inspected the request.';
        // A user can quote a catalog; only marked parts belong to memory.
        // ユーザーがカタログを引用することもあるので、印（メタデータ）の付いたパートだけをメモリとみなす。
        const quotedCatalog = {
          text: snapshotText('quoted'),
          partMetadata: { user_note: true },
        };
        const compacted: Content[] = summary
          ? [
              { role: 'user', parts: [{ text: summary }] },
              { role: 'model', parts: [{ text: reply }] },
            ]
          : [];
        const history: Content[] = [
          prelude,
          ...compacted,
          ...retained.flatMap((version): Content[] => [
            {
              role: 'user',
              parts: [
                realUser,
                {
                  text: snapshotText(version),
                  partMetadata: { [AUTO_MEMORY_SNAPSHOT_METADATA]: true },
                },
              ],
            },
            { role: 'model', parts: [{ text: reply }] },
          ]),
          { role: 'user', parts: [realUser, quotedCatalog] },
        ];
        const before = structuredClone(history);
        const getHistoryShallow = vi.fn().mockReturnValue(history);
        const config = makeChatConfig({ total, history });
        const chat = config.getLlmClient().getChat();
        Object.assign(chat, { getHistoryShallow });
        Object.assign(config, {
          getAutoMemoryPrompt: () => policy,
          getAutoMemoryContext: () => (current ? catalog(current) : ''),
        });

        const data = await collectContextData(config, true);
        const expectedMemory =
          estimateContextTextTokens(policy) +
          billed.reduce(
            (sum, version) =>
              sum + estimateContextTextTokens(snapshotText(version)),
            0,
          );
        const expectedMessages =
          (retained.length + 1) * estimateContextTextTokens(realUser.text) +
          retained.length * estimateContextTextTokens(reply) +
          estimateContextTextTokens(quotedCatalog.text) +
          (summary
            ? estimateContextTextTokens(summary) +
              estimateContextTextTokens(reply)
            : 0);
        expect(data.breakdown.messages).toBe(expectedMessages);
        expect(data.breakdown.memoryFiles).toBe(expectedMemory);
        expect(data.memoryFiles).toEqual([
          { path: t('auto memory'), tokens: expectedMemory },
        ]);
        expect(data.breakdown.startupContext).toBe(
          estimateContextTextTokens(environmentReminder),
        );
        expect(data.breakdown.skills).toBe(
          estimateContextTextTokens(listingReminder),
        );
        expect(data.totalTokens).toBe(total);
        if (total) {
          expect(data.breakdown.freeSpace).toBe(
            200_000 - total - data.breakdown.autocompactBuffer,
          );
        } else {
          expect(data.breakdown.freeSpace).toBe(
            200_000 -
              sumRows(data.breakdown) -
              data.breakdown.autocompactBuffer,
          );
        }
        expect(getHistoryShallow).toHaveBeenCalledWith();
        expect(chat.getHistory).not.toHaveBeenCalled();
        expect(history).toEqual(before);
        expect(history.at(-1)?.parts?.[0]).toBe(realUser);
        expect(history.at(-1)?.parts?.[1]).toBe(quotedCatalog);
      },
    );

    // 【補足】前置き（prelude）のうち、スキル一覧のリマインダーは skills に、残り（環境情報）は
    // startupContext に計上され、スキルの詳細行にはそのエントリ分のトークン数が付くこと。
    // 会話 2 件は messages に 300 トークン（100 + 200）。
    it('bills the skill listing as sent under skills and the rest of the prelude as startup context', async () => {
      const data = await collectContextData(
        makeChatConfig({
          total: 100_000,
          history: [prelude, ...conversation],
        }),
        true,
      );

      expect(data.breakdown.skills).toBe(
        estimateContextTextTokens(listingReminder),
      );
      expect(data.breakdown.startupContext).toBe(
        estimateContextTextTokens(environmentReminder),
      );
      expect(data.skills).toEqual([
        expect.objectContaining({
          name: 'report-builder',
          tokens: estimateContextTextTokens(skillEntry),
        }),
      ]);
      expect(data.breakdown.messages).toBe(300);
    });

    // 【補足】各行の合計が API の合計を下回っても、差分を「残差（residual）」として
    // unattributed 行に押し込まないこと（以前の実装では差分を帰属不明行にしていた）。
    it('allows estimates below the provider total without generating a residual', async () => {
      const data = await collectContextData(
        makeChatConfig({
          total: 100_000,
          history: [prelude, ...conversation],
        }),
        false,
      );

      expect(sumRows(data.breakdown)).toBeLessThan(data.totalTokens);
      expect(data.breakdown.messages).toBe(300);
      expect(data.breakdown).not.toHaveProperty('unattributed');
    });

    // 【補足】API の使用量（合計・キャッシュ・推定フラグ）がどうであっても、カテゴリ別・詳細行の
    // 見積もりは変わらないこと。同じ Config で「使用量あり」と「合計 0（raw）」の 2 回集計して比較する。
    // MCP ツールは Object.create(DiscoveredMCPTool.prototype) で本物のクラスのインスタンスに
    // 見せかけ（instanceof 判定を通すため）、必要なプロパティだけ defineProperties で定義している。
    // `%j` はテスト名に引数を JSON で埋め込む記法。
    it.each([
      { total: 0, cached: 0, estimated: false },
      { total: 7, cached: 0, estimated: false },
      { total: 100_000, cached: 90_000, estimated: false },
      { total: 500, cached: 0, estimated: true },
    ])(
      'keeps category and detail estimates independent of usage: %j',
      async (usage) => {
        const mcpSchema = {
          name: 'mcp__server__report',
          description: 'Build a report. '.repeat(40),
        };
        const mcpTool = Object.defineProperties(
          Object.create(DiscoveredMCPTool.prototype),
          {
            name: { value: mcpSchema.name },
            serverName: { value: 'server' },
            serverToolName: { value: 'report' },
            schema: { value: mcpSchema },
          },
        );
        const builtinTool = {
          name: 'read_file',
          schema: { name: 'read_file', description: 'Read a file.' },
        };
        const history = [
          prelude,
          { role: 'user', parts: [{ text: 'c'.repeat(772) }] },
          skillResponse(trackedBody),
        ];
        const config = makeChatConfig({
          ...usage,
          history,
          tools: [skillToolDouble, mcpTool, builtinTool],
          skillList: trackedSkillList,
        });
        vi.mocked(config.getSystemPrompt).mockReturnValue('s'.repeat(40_000));
        vi.mocked(config.getUserMemory).mockReturnValue(
          '--- Context from: QWEN.md ---\nProject instructions.\n--- End of Context from: QWEN.md ---',
        );
        vi.mocked(config.getAutoMemoryPrompt).mockReturnValue('Memory policy.');
        const data = await collectContextData(config, true);
        const chat = config.getLlmClient().getChat();
        vi.mocked(chat.getLastPromptTokenCount).mockReturnValue(0);
        const raw = await collectContextData(config, true);

        for (const category of [
          'systemPrompt',
          'builtinTools',
          'mcpTools',
          'instructionFiles',
          'memoryFiles',
          'skills',
          'startupContext',
          'messages',
        ] as const) {
          expect(data.breakdown[category]).toBe(raw.breakdown[category]);
        }
        for (const details of [
          'builtinTools',
          'mcpTools',
          'instructionFiles',
          'memoryFiles',
          'skills',
        ] as const) {
          expect(data[details]).toEqual(raw[details]);
        }
        expect(data.totalTokens).toBe(usage.total);
        expect(data.isEstimated).toBe(!usage.total || usage.estimated);
        expect(data.breakdown.messages).toBe(193);
        expect(data.breakdown).not.toHaveProperty('unattributed');
        expect(formatContextUsageText(data)).not.toContain('Unattributed');
        expect(data.breakdown.cachedTokens).toBe(usage.cached);
        expect(data.breakdown.freeSpace).toBe(
          Math.max(
            0,
            data.contextWindowSize -
              (usage.total || sumRows(raw.breakdown)) -
              data.breakdown.autocompactBuffer,
          ),
        );
        expect(data.breakdown.startupContext).toBe(
          estimateContextTextTokens(environmentReminder),
        );
        expect(data.skills[0]!.tokens).toBe(
          estimateContextTextTokens(skillEntry),
        );
        expect(data.skills[0]!.bodyTokens).toBe(
          estimateContextTextTokens(trackedBody),
        );
      },
    );

    it('charges nested tool media at the flat image budget, not as base64 text', async () => {
      // Tool media rides on `functionResponse.parts[k].inlineData.data` — the
      // carrier core's tools actually use. Serializing the whole part bills
      // 400,000 ASCII chars (~100,000 tokens) as conversation text.
      // ツールが返す画像などのメディアは `functionResponse.parts[k].inlineData.data` に載る
      // （core のツールが実際に使う運び方）。パート全体を文字列化して数えると、
      // ASCII 40 万文字（約 10 万トークン）を会話テキストとして計上してしまう。
      // 【補足】画像はモデル側で固定の予算（flat image budget）として扱うのが実態に近い。
      const withScreenshot = [
        prelude,
        {
          role: 'model',
          parts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'read_file',
                response: { output: 'ok' },
                parts: [
                  {
                    inlineData: {
                      mimeType: 'image/png',
                      data: 'A'.repeat(400_000),
                    },
                  },
                ],
              },
            },
          ],
        } as unknown as Content,
      ];

      const billed = await collectContextData(
        makeChatConfig({ total: 40_000, history: withScreenshot }),
        false,
      );
      const control = await collectContextData(
        makeChatConfig({ total: 40_000, history: [prelude] }),
        false,
      );

      // Media belongs to messages, so no overhead row moves.
      // メディアは messages に属するので、オーバーヘッド系の行（システムプロンプト・スキル等）は変わらない。
      // 【補足】比較用の control（画像なし）と比べ、messages が「レスポンス本体の JSON 分 +
      // 画像 1 枚の固定見積もり（imageTokenEstimate）」に等しいことを確認している。
      expect(control.breakdown.systemPrompt).toBeGreaterThan(1_000);
      expect(billed.breakdown.systemPrompt).toBe(
        control.breakdown.systemPrompt,
      );
      expect(billed.breakdown.skills).toBe(control.breakdown.skills);
      expect(billed.breakdown.messages).toBe(
        estimateContextTextTokens(
          JSON.stringify({
            id: 'call-1',
            name: 'read_file',
            response: { output: 'ok' },
          }),
        ) + resolveSlimmingConfig(undefined).imageTokenEstimate,
      );
    });

    it('charges a top-level media part at the flat image budget', async () => {
      // Pasted screenshots and the images core re-embeds after compaction ride
      // as top-level `inlineData` parts, not nested in a tool response. With no
      // arm for that shape the image contributed zero — in the API branch its
      // cost leaked to `unattributed`, and in the estimated branch it vanished
      // from `rawContent`, which `freeSpace` and `tierTokens` read.
      //
      // 日本語
      // 貼り付けたスクリーンショットや、圧縮後に core が埋め込み直す画像は、ツール応答の中では
      // なくトップレベルの `inlineData` パートとして載る。この形を扱う分岐が無いと画像の寄与は
      // 0 になっていた。API の合計がある分岐ではそのコストが `unattributed` に漏れ、推定の分岐では
      // `rawContent`（`freeSpace` や `tierTokens` が参照する値）から消えてしまっていた。
      const imageTokens = resolveSlimmingConfig(undefined).imageTokenEstimate;
      const data = await collectContextData(
        makeChatConfig({
          total: 100_000,
          history: [
            prelude,
            {
              role: 'user',
              parts: [
                { text: 'a'.repeat(400) },
                {
                  inlineData: {
                    mimeType: 'image/png',
                    data: 'A'.repeat(400_000),
                  },
                },
              ],
            } as unknown as Content,
          ],
        }),
        false,
      );

      // An exact delta, not an upper bound: the text part is 400 ASCII chars
      // (100 tokens) and the image is billed at the flat per-image budget.
      // 上限値ではなく厳密な差分で検証する。テキストパートは ASCII 400 文字（100 トークン）で、
      // 画像は 1 枚あたりの固定予算で計上される。
      expect(data.breakdown.messages).toBe(100 + imageTokens);
    });

    it('does not deflate rows when the total is itself a char/4 estimate', async () => {
      // `compressFast()` and resume seeding stamp a total measured by core's
      // char/4 estimator. These categories use the CJK-aware one, up to ~6x
      // larger on CJK text, so dividing the two deflated every row.
      //
      // 日本語
      // `compressFast()` やセッション再開（resume）時の初期値設定は、core の「文字数 / 4」推定器で
      // 測った合計を記録する。一方ここでのカテゴリ別見積もりは CJK（中国語・日本語・韓国語）を考慮した
      // 推定器を使い、CJK テキストでは最大約 6 倍大きくなる。そのため両者の比率で割り戻すと
      // 全行が不当に縮小（deflate）されていた。
      // 【補足】合計自体が推定値（estimated: true）の場合は、行の値をスケーリングしないことを確認する。
      const cjk = '中'.repeat(100_000);
      const history = [prelude, { role: 'user', parts: [{ text: cjk }] }];
      const estimatedTotal = Math.ceil(cjk.length / 4);

      // Reference: the same config with no provider count renders the raw,
      // unscaled estimates.
      // 比較基準: プロバイダーの値が無い同じ設定では、生の（スケーリングしない）見積もりが表示される。
      const unscaled = await collectContextData(
        makeChatConfig({ total: 0, history }),
        false,
      );
      const data = await collectContextData(
        makeChatConfig({ total: estimatedTotal, history, estimated: true }),
        false,
      );

      expect(unscaled.breakdown.systemPrompt).toBeGreaterThan(1_000);
      expect(unscaled.breakdown.startupContext).toBeGreaterThan(0);
      expect(data.breakdown.systemPrompt).toBe(unscaled.breakdown.systemPrompt);
      expect(data.breakdown.startupContext).toBe(
        unscaled.breakdown.startupContext,
      );
      expect(data.breakdown.skills).toBe(unscaled.breakdown.skills);
      expect(data.breakdown.messages).toBe(estimateContextTextTokens(cjk));
      expect(data.breakdown.messages).toBe(unscaled.breakdown.messages);
    });

    it('preserves conversation estimates when only the conversation overshoots', async () => {
      // Two ordinary triggers push `rawContent` past a provider-reported total
      // without any overhead row being wrong: the CJK-aware estimator runs
      // several times higher than the provider's count on zh-heavy text, and
      // `totalTokens` is the last request's prompt count, which excludes the
      // answer added since. Scaling the rows by total/rawContent deflated every
      // row. Neither case should cap the independently measured conversation.
      //
      // 日本語
      // オーバーヘッド行がどれも間違っていなくても、`rawContent`（見積もり合計）がプロバイダー報告の
      // 合計を超える典型的な原因が 2 つある:
      //   1. CJK 対応の推定器は、中国語が多いテキストでプロバイダーの値より数倍大きく出る
      //   2. `totalTokens` は直前のリクエストのプロンプト数なので、その後に追加された回答を含まない
      // 以前は行を total / rawContent の比率で縮めていたため全行が小さくなっていた。
      // どちらの場合も、独立に測った会話（messages）の値に上限をかけてはならない。
      const cjkHistory: Content[] = [
        prelude,
        { role: 'user', parts: [{ text: '中'.repeat(100_000) }] },
      ];
      const cjkUnscaled = await collectContextData(
        makeChatConfig({ total: 0, history: cjkHistory }),
        false,
      );
      const cjkData = await collectContextData(
        makeChatConfig({ total: 57_000, history: cjkHistory }),
        false,
      );

      expect(cjkUnscaled.breakdown.systemPrompt).toBeGreaterThan(1_000);
      expect(cjkData.breakdown.systemPrompt).toBe(
        cjkUnscaled.breakdown.systemPrompt,
      );
      expect(cjkData.breakdown.messages).toBe(cjkUnscaled.breakdown.messages);
      expect(cjkData.breakdown.messages).toBe(150_000);

      // Pure ASCII with an exact estimator: the stale-by-one-response gap
      // alone overshoots the provider total on every completed turn.
      // 純粋な ASCII で推定器が正確な場合でも、「応答 1 回分古い」ずれだけで、ターンが完了するたびに
      // プロバイダーの合計を上回る。
      // 【補足】会話は 100 + 40,000/4 = 10,100 トークンで、システムプロンプト等のオーバーヘッドを
      // 足すと合計 15,000 を超える状況を作っている【推測】。それでも messages は 10,100 のまま。
      const asciiHistory: Content[] = [
        prelude,
        conversation[0]!,
        { role: 'model', parts: [{ text: 'b'.repeat(40_000) }] },
      ];
      const asciiUnscaled = await collectContextData(
        makeChatConfig({ total: 0, history: asciiHistory }),
        false,
      );
      const asciiData = await collectContextData(
        makeChatConfig({ total: 15_000, history: asciiHistory }),
        false,
      );

      expect(asciiData.breakdown.systemPrompt).toBe(
        asciiUnscaled.breakdown.systemPrompt,
      );
      expect(asciiData.breakdown.messages).toBe(
        asciiUnscaled.breakdown.messages,
      );
      expect(asciiData.breakdown.messages).toBe(10_100);
    });

    it('preserves estimates above a total seeded by compression or resume', async () => {
      // The total core stamps after a compression or resume covers the
      // compressed history alone, so a session carrying heavy declarations can
      // stamp a total smaller than the measured overhead.
      // 圧縮や再開の後に core が記録する合計は圧縮後の履歴だけを対象にしている。そのため大量の
      // ツール宣言などを持つセッションでは、測ったオーバーヘッドより小さい合計が記録されうる。
      // 【補足】その場合でも Used には記録された合計（500）を、各行には見積もりをそのまま表示し、
      // 「Token usage is estimated（推定値）」の注記を付けることを確認する。
      const data = await collectContextData(
        makeChatConfig({
          total: 500,
          history: [prelude, ...conversation],
          estimated: true,
        }),
        false,
      );

      expect(data.totalTokens).toBe(500);
      expect(data.isEstimated).toBe(true);
      expect(data.breakdown.systemPrompt).toBeGreaterThan(data.totalTokens);
      expect(data.breakdown.messages).toBe(300);
      const text = formatContextUsageText(data);
      expect(text).toMatch(/^ {2}Used +500 tokens \(/m);
      expect(text).toMatch(/^ {2}Messages +300 tokens \(/m);
      expect(text).toContain('Token usage is estimated');
    });

    it('never derives messages from the cached count', async () => {
      const data = await collectContextData(
        makeChatConfig({
          total: 100_000,
          cached: 90_000,
          history: [prelude, ...conversation],
        }),
        false,
      );

      // The old `total − cached` derivation would print 10_000 here.
      // 古い「合計 − キャッシュ」で messages を求める方式だと、ここでは 10_000 と表示されてしまう。
      // 【補足】キャッシュ済みトークン数は会話量とは無関係（システムプロンプト等も含む）なので、
      // messages は履歴から独立に見積もる（300）。
      expect(data.breakdown.messages).toBe(300);
      expect(data.breakdown.cachedTokens).toBe(90_000);
    });

    // 【補足】追跡されているスキル本文（skill ツールの結果として履歴に入った本文）は skills に
    // 計上し、messages からは除外すること。skills の合計は「skill ツール定義 + 送信したスキル一覧 +
    // ロード済み本文」の 3 項。テキスト表示では「body loaded」が 1 回だけ出ること。
    it('bills a tracked skill body under skills and keeps it out of messages', async () => {
      const data = await collectContextData(
        makeChatConfig({
          total: 100_000,
          tools: [skillToolDouble],
          // Production declares the skill tool, so `allToolsTokens` already
          // carries its definition and no clamp deficit spills into skills.
          // 本番では skill ツールが宣言されるので、`allToolsTokens` が既にその定義分を含み、
          // 下限補正（clamp）の不足分が skills に流れ込むことはない。
          declared: [skillToolSchema],
          skillList: trackedSkillList,
          history: [prelude, conversation[0]!, skillResponse(trackedBody)],
        }),
        true,
      );

      expect(data.breakdown.messages).toBe(100);
      expect(data.skills[0]).toEqual({
        name: 'report-builder',
        tokens: estimateContextTextTokens(skillEntry),
        loaded: true,
        bodyTokens: estimateContextTextTokens(trackedBody),
      });
      // The three terms `skillsTokens` adds — tool definition, the listing as
      // sent, and the loaded body, which no fixture made nonzero before.
      // `skillsTokens` が足し合わせる 3 項 — ツール定義、送信したスキル一覧、そしてロード済み本文
      // （以前はどのフィクスチャでも 0 でない値にしていなかった項）。
      expect(data.breakdown.skills).toBe(
        estimateContextTextTokens(JSON.stringify(skillToolSchema)) +
          estimateContextTextTokens(listingReminder) +
          estimateContextTextTokens(trackedBody),
      );
      const text = formatContextUsageText(data);
      expect(text).not.toContain('report-builder (body loaded)');
      expect(text).not.toContain('report-builder (active)');
      expect(text.match(/body loaded/g)).toHaveLength(1);
    });

    // 【補足】同じスキル本文が履歴に 2 回入った場合（同じスキルを 2 回呼んだ等）、skills に計上
    // するのは 1 回分だけで、2 回目は messages に計上すること。API 合計の有無と、本文の後ろに
    // 追記（suffix）が付く場合の組み合わせ 4 通りで確認する。また集計を何度実行しても結果が変わらず、
    // ツール側の追跡情報（trackedBodies）を書き換えない（消費しない）ことも確認する。
    it.each([
      { total: 0, suffix: '' },
      { total: 100_000, suffix: '' },
      { total: 0, suffix: '\nRestored invocation metadata.' },
      { total: 100_000, suffix: '\nRestored invocation metadata.' },
    ])(
      'bills repeated copies of a tracked body (API total $total, suffix "$suffix")',
      async ({ total, suffix }) => {
        const emittedBody = trackedBody + suffix;
        const trackedBodies = new Map([[trackedBody, 'report-builder']]);
        const options = {
          total,
          tools: [
            {
              ...skillToolDouble,
              getLoadedSkillContentNames: () => trackedBodies,
            },
          ],
          declared: [skillToolSchema],
          skillList: trackedSkillList,
          history: [prelude, conversation[0]!, skillResponse(emittedBody)],
        };
        const once = await collectContextData(makeChatConfig(options), true);
        const repeatedConfig = makeChatConfig({
          ...options,
          history: [...options.history, skillResponse(emittedBody)],
        });
        const repeated = await collectContextData(repeatedConfig, true);
        const responseTokens = estimateContextTextTokens(
          JSON.stringify({ name: 'skill', response: { output: emittedBody } }),
        );

        // The estimated path reports the same conversation estimate as
        // `messages` instead of hiding it, so both paths bill it identically.
        // 推定の経路でも会話の見積もりを隠さず `messages` として報告するので、
        // API 合計あり/なしの両経路で同じように計上される。
        expect(once.breakdown.messages).toBe(100);
        expect(repeated.breakdown.messages).toBe(100 + responseTokens);
        expect(repeated.breakdown.skills).toBe(once.breakdown.skills);
        expect(repeated.skills).toEqual(once.skills);
        expect(repeated.totalTokens).toBe(total);
        if (!total) {
          expect(repeated.breakdown.freeSpace).toBe(
            once.breakdown.freeSpace - responseTokens,
          );
        }
        // Accounting must not consume the live tool's history tracking.
        // 集計処理が、稼働中のツールが持つ履歴の追跡情報を消費（変更）してはならない。
        expect(await collectContextData(repeatedConfig, true)).toEqual(
          repeated,
        );
        expect(trackedBodies).toEqual(
          new Map([[trackedBody, 'report-builder']]),
        );
      },
    );

    it('attributes the emitted body with a backslash skill filePath', async () => {
      // Attribution uses the body actually emitted by core, without rebuilding
      // it from the current file path or content.
      // 帰属判定には core が実際に出力した本文を使い、現在のファイルパスや内容から
      // 本文を組み立て直すことはしない。
      // 【補足】Windows 形式（バックスラッシュ区切り）のパスでも、出力済み本文との照合で
      // 正しく skills に帰属できることを確認している。
      const windowsFilePath = 'C:\\skills\\report-builder\\SKILL.md';
      const windowsBody = buildSkillLlmContent(
        path.dirname(windowsFilePath),
        skillBody,
      );
      const data = await collectContextData(
        makeChatConfig({
          total: 100_000,
          tools: [
            {
              ...skillToolDouble,
              getLoadedSkillContentNames: () =>
                new Map([[windowsBody, 'report-builder']]),
            },
          ],
          skillList: [
            {
              name: 'report-builder',
              description: 'Build reports',
              level: 'project',
              filePath: windowsFilePath,
              body: skillBody,
            },
          ],
          history: [prelude, conversation[0]!, skillResponse(windowsBody)],
        }),
        true,
      );

      expect(data.breakdown.messages).toBe(100);
      expect(data.skills[0]).toEqual({
        name: 'report-builder',
        tokens: estimateContextTextTokens(skillEntry),
        loaded: true,
        bodyTokens: estimateContextTextTokens(windowsBody),
      });
    });

    it('bills a skill response whose body was never tracked as messages', async () => {
      // Two production shapes reach this line: the Skill tool returns a
      // same-named command's expanded prompt without calling `onSkillLoaded`,
      // and `/restore` / compression clear the tracking while the body stays in
      // history. Neither is billed under `skills`, so neither may be skipped
      // here — a name-keyed skip dropped those tokens into `unattributed`,
      // which owns nothing.
      //
      // 日本語
      // 本番では 2 つの形でこの行に到達する: (1) Skill ツールが同名コマンドの展開済みプロンプトを
      // `onSkillLoaded` を呼ばずに返す場合、(2) `/restore` や圧縮によって追跡情報は消えたが本文は
      // 履歴に残っている場合。どちらも `skills` には計上されないので、ここで読み飛ばしてはならない。
      // 以前の「名前をキーに読み飛ばす」実装では、そのトークンが何も所有しない `unattributed` に落ちていた。
      const commandOutput = 'Expanded command prompt.\n'.repeat(160);
      const expected =
        100 +
        estimateContextTextTokens(
          JSON.stringify({
            name: 'skill',
            response: { output: commandOutput },
          }),
        );

      const untracked = await collectContextData(
        makeChatConfig({
          total: 100_000,
          history: [prelude, conversation[0]!, skillResponse(commandOutput)],
        }),
        false,
      );
      // A skill tool that tracks a *different* body must not change the answer.
      // 「別の」本文を追跡している skill ツールがあっても、結果が変わってはならない。
      const trackingOtherBody = await collectContextData(
        makeChatConfig({
          total: 100_000,
          tools: [skillToolDouble],
          skillList: trackedSkillList,
          history: [prelude, conversation[0]!, skillResponse(commandOutput)],
        }),
        false,
      );

      expect(untracked.breakdown.messages).toBe(expected);
      expect(trackingOtherBody.breakdown.messages).toBe(expected);
    });

    it('gives a detail row to a listing entry listSkills does not return', async () => {
      // `collectAvailableSkillEntries` merges model-invocable commands (a user's
      // `.qwen/commands/*.toml`, extension saved workflows) into the listing, so
      // their tokens are inside the measured block `skills` bills while
      // `listSkills()` never returns them: billed with no row.
      //
      // 日本語
      // `collectAvailableSkillEntries` は、モデルが呼び出せるコマンド（ユーザーの
      // `.qwen/commands/*.toml` や拡張機能の保存済みワークフロー）もスキル一覧にマージする。
      // そのためそれらのトークンは `skills` が計上する測定ブロックの中に含まれるが、`listSkills()` は
      // それらを返さない。つまり計上はされるのに詳細行が無い状態になっていた。
      // 【補足】一覧に載っている deploy-check にも詳細行（loaded: false）が作られることを確認する。
      const commandEntry =
        '<skill>\n<name>\ndeploy-check\n</name>\n<description>\nRun the deploy checks\n</description>\n</skill>';
      const commandListing = wrapSystemReminder(
        `The following skills are available for use with the Skill tool.\n\n<available_skills>\n${[
          skillEntry,
          commandEntry,
        ].join('\n')}\n</available_skills>`,
      );

      const data = await collectContextData(
        makeChatConfig({
          total: 100_000,
          history: [
            {
              role: 'user',
              parts: [{ text: commandListing }, { text: environmentReminder }],
            },
            ...conversation,
          ],
        }),
        true,
      );

      expect(data.breakdown.skills).toBe(
        estimateContextTextTokens(commandListing),
      );
      expect(data.skills).toContainEqual({
        name: 'deploy-check',
        tokens: estimateContextTextTokens(commandEntry),
        loaded: false,
      });
    });

    it('bills a mid-session skill listing under skills, not under messages', async () => {
      // A skill enabled after startup is announced by a tail `<system-reminder>`
      // (`buildChangedSkillsReminder`) that `getStartupContextLength` never
      // inspects. Without measuring it here the entry's row printed `0 tokens`
      // while its text was billed to `messages`.
      //
      // 日本語
      // 起動後に有効化されたスキルは、履歴末尾の `<system-reminder>`（`buildChangedSkillsReminder` が
      // 生成）で告知され、`getStartupContextLength` はそれを調べない。ここで測らないと、そのスキルの
      // 行は `0 tokens` と表示される一方、その文章は `messages` に計上されていた。
      const lateEntry =
        '<skill>\n<name>\nlate-skill\n</name>\n<description>\nArrived after startup\n</description>\n<location>\nproject\n</location>\n</skill>';
      const delta = wrapSystemReminder(
        `The following skills/commands became available after startup and can now be invoked via the Skill tool by name.\n\n<available_skills>\n${lateEntry}\n</available_skills>`,
      );
      const lateSkill = {
        name: 'late-skill',
        description: 'Arrived after startup',
        level: 'project',
        filePath: '/skills/late-skill/SKILL.md',
      };

      const data = await collectContextData(
        makeChatConfig({
          total: 100_000,
          skillList: [
            {
              name: 'report-builder',
              description: 'Build reports',
              level: 'project',
              filePath: '/skills/report-builder/SKILL.md',
            },
            lateSkill,
          ],
          history: [
            prelude,
            { role: 'user', parts: [{ text: delta }] },
            ...conversation,
          ],
        }),
        true,
      );

      expect(data.skills.find((skill) => skill.name === 'late-skill')).toEqual({
        name: 'late-skill',
        tokens: estimateContextTextTokens(lateEntry),
        loaded: false,
        bodyTokens: undefined,
      });
      // Both listings, and only the two conversation turns.
      // skills は両方の一覧（起動時 + 途中追加）、messages は会話 2 ターン分だけ。
      expect(data.breakdown.skills).toBe(
        estimateContextTextTokens(listingReminder) +
          estimateContextTextTokens(delta),
      );
      expect(data.breakdown.messages).toBe(300);
    });

    // 【補足】テキスト表示に「Startup context」と「Cached prefix」の行は出すが、旧仕様の
    // unattributed（残差）がデータに入っていても「Unattributed」行は表示しないこと
    // （古い形式のデータを受け取った場合への後方互換）。
    it('prints startup context and cached rows while ignoring legacy residuals', async () => {
      const data = await collectContextData(
        makeChatConfig({
          total: 100_000,
          cached: 40_000,
          history: [prelude, ...conversation],
        }),
        false,
      );
      data.breakdown.unattributed = 900;
      const text = formatContextUsageText(data);

      expect(text).toContain('Startup context');
      expect(text).not.toContain('Unattributed');
      expect(text).toContain('Cached prefix');
    });

    it('bills tool calls and ordinary tool output as messages (#12033)', async () => {
      // The two arms of `estimateConversationTokens` that dominate a real
      // tool-using session's history: a `functionCall` part and a
      // `functionResponse` from an ordinary (non-skill) tool. Unbilled, their
      // whole cost migrates into `unattributed` — the mis-attribution #12033
      // exists to remove — while `messages` reads near-zero.
      // No media part here on purpose: nested `inlineData` is billed at the
      // flat image budget, which 'charges nested tool media at the flat image
      // budget, not as base64 text' pins. The skill-response arms stay pinned
      // by their own two cases above; this one uses a different tool name so
      // it cannot mask a regression in the `ToolNames.SKILL` condition.
      //
      // 日本語
      // 実際にツールを使うセッションの履歴で大半を占めるのは、`estimateConversationTokens` の
      // 2 つの分岐、すなわち `functionCall`（ツール呼び出し）パートと、通常の（スキルではない）
      // ツールからの `functionResponse` である。これらが計上されないと、そのコスト全体が
      // `unattributed` に移り（#12033 が解消しようとしている誤帰属そのもの）、`messages` はほぼ 0 になる。
      // ここにメディアパートを入れていないのは意図的: ネストした `inlineData` は固定の画像予算で
      // 計上され、それは 'charges nested tool media at the flat image budget, not as base64 text' の
      // テストで固定している。スキル応答の分岐は上の 2 ケースで固定済みで、このケースは別のツール名を
      // 使うことで `ToolNames.SKILL` 条件の退行（regression）を覆い隠さないようにしている。
      const toolCall = {
        id: 'call-1',
        name: 'run_shell_command',
        args: { command: 'npm test' },
      };
      const toolResponse = {
        id: 'call-1',
        name: 'run_shell_command',
        response: { output: 'x'.repeat(8_000) },
      };

      const data = await collectContextData(
        makeChatConfig({
          total: 100_000,
          history: [
            prelude,
            conversation[0]!,
            { role: 'model', parts: [{ functionCall: toolCall }] },
            {
              role: 'user',
              parts: [{ functionResponse: toolResponse }],
            } as unknown as Content,
          ],
        }),
        false,
      );

      // `estimateFunctionResponseTokens` serializes exactly these three keys.
      // `estimateFunctionResponseTokens` はちょうどこの 3 キー（id・name・response）を文字列化して数える。
      expect(data.breakdown.messages).toBe(
        100 +
          estimateContextTextTokens(JSON.stringify(toolCall)) +
          estimateContextTextTokens(JSON.stringify(toolResponse)),
      );
    });

    it('bills generated control declarations without undeclared MCP schemas', async () => {
      // Own value properties shadow the prototype's getters (Object.assign
      // would trip the setter-less `schema` accessor on DeclarativeTool).
      // 自前の値プロパティ（defineProperties で定義）がプロトタイプの getter を覆い隠す
      // （Object.assign を使うと、DeclarativeTool の setter の無い `schema` アクセサに代入しようとして失敗する）。
      // 【補足】このテストの意図: レジストリにあっても宣言されていない MCP ツール（big_tool）は
      // mcpTools に 0 として計上し、コードモード等で生成された制御用の宣言（exec）は、レジストリ上の
      // 元のスキーマではなく実際に宣言されたスキーマで builtinTools に計上すること。
      const mcpToolDouble = Object.defineProperties(
        Object.create(DiscoveredMCPTool.prototype),
        {
          name: { value: 'mcp__server__big_tool' },
          serverName: { value: 'server' },
          serverToolName: { value: 'big_tool' },
          alwaysLoad: { value: true },
          schema: {
            value: {
              name: 'mcp__server__big_tool',
              description: `Big MCP tool ${'x'.repeat(400)}`,
              parameters: { type: 'OBJECT', properties: {} },
            },
          },
        },
      ) as DiscoveredMCPTool;
      const controlSchema = {
        name: 'exec',
        description: 'Generated code-mode bindings. '.repeat(8),
        parameters: { type: 'OBJECT', properties: {} },
      };
      const tools = [
        { ...skillToolDouble, getLoadedSkillContentNames: () => new Map() },
        mcpToolDouble,
        {
          name: controlSchema.name,
          schema: { ...controlSchema, description: 'Original exec schema' },
        },
      ];
      const declared = [skillToolSchema, controlSchema];
      const history = [prelude, ...conversation];

      const unscaled = await collectContextData(
        makeChatConfig({ total: 0, tools, declared, history }),
        true,
      );
      // Free space retains its zero floor when the estimate exceeds the window.
      // 見積もりがウィンドウを超えても、空き容量は 0 を下限として保つ（負にならない）。
      expect(unscaled.breakdown.freeSpace).toBe(
        Math.max(
          0,
          unscaled.contextWindowSize -
            sumRows(unscaled.breakdown) -
            unscaled.breakdown.autocompactBuffer,
        ),
      );
      expect(unscaled.breakdown.mcpTools).toBe(0);
      expect(unscaled.breakdown.builtinTools).toBe(
        estimateContextTextTokens(JSON.stringify(declared)) -
          estimateContextTextTokens(JSON.stringify(skillToolSchema)),
      );
      expect(unscaled.builtinTools).toEqual([
        {
          name: 'exec',
          tokens: estimateContextTextTokens(JSON.stringify(controlSchema)),
        },
      ]);
      const undeclared = await collectContextData(
        makeChatConfig({ total: 0, tools, declared: [], history }),
        true,
      );
      expect(undeclared.builtinTools).toEqual([]);
      expect(undeclared.mcpTools).toEqual([]);
      expect(undeclared.breakdown.mcpTools).toBe(0);
      expect(undeclared.breakdown.skills).toBe(
        estimateContextTextTokens(listingReminder),
      );
      expect(undeclared.breakdown.freeSpace).toBe(
        Math.max(
          0,
          undeclared.contextWindowSize -
            sumRows(undeclared.breakdown) -
            undeclared.breakdown.autocompactBuffer,
        ),
      );
      // The provider-side total: the measured overhead plus the 300-token
      // conversation, so exactly 300 tokens are left for `messages`.
      // プロバイダー側の合計を「測ったオーバーヘッド + 300 トークンの会話」にしておくと、
      // `messages` にはちょうど 300 トークンが残る。
      // 【補足】続く for ループでは、合計 0 / 宣言なし / 合計ちょうど / 合計 1 の 4 条件でも、
      // 未宣言の MCP ツールは 0 のまま・messages は 300・builtinTools は宣言の有無に応じた基準値と
      // 一致することを確認する。最後に MCP ツールを宣言に加えると（exposed）、mcpTools に行が出る。
      const total =
        unscaled.breakdown.systemPrompt +
        (unscaled.breakdown.startupContext ?? 0) +
        estimateContextTextTokens(listingReminder) +
        estimateContextTextTokens(JSON.stringify(declared)) +
        300;
      const data = await collectContextData(
        makeChatConfig({ total, tools, declared, history }),
        false,
      );

      expect(data.breakdown.messages).toBe(300);
      expect(sumRows(data.breakdown)).toBe(total);

      for (const options of [
        { total: 0, tools, declared, history },
        { total: 0, tools, declared: [], history },
        { total, tools, declared, history },
        { total: 1, tools, declared, history },
      ]) {
        const detailed = await collectContextData(
          makeChatConfig(options),
          true,
        );
        expect(detailed.mcpTools).toEqual([]);
        expect(detailed.breakdown.mcpTools).toBe(0);
        expect(detailed.breakdown.messages).toBe(300);
        const reference = options.declared.length ? unscaled : undeclared;
        expect(detailed.builtinTools).toEqual(reference.builtinTools);
        expect(detailed.breakdown.builtinTools).toBe(
          reference.breakdown.builtinTools,
        );
      }

      const exposed = await collectContextData(
        makeChatConfig({
          total: 0,
          tools,
          declared: [...declared, mcpToolDouble.schema],
          history,
        }),
        true,
      );
      expect(exposed.mcpTools).toEqual([
        {
          name: 'server__big_tool',
          tokens: estimateContextTextTokens(
            JSON.stringify(mcpToolDouble.schema),
          ),
        },
      ]);
    });

    // 【補足】skills のうち「skill ツール定義」の項は、実際に宣言（出力）されたスキーマで数え、
    // 宣言されていなければ 0 にすること。一方、ロード済み本文の計上は宣言の有無に関係なく維持する。
    // skill ツールは builtinTools 側には出さない（skills に寄せる）ことも確認する。
    it.each([false, true])(
      'uses the emitted Skill schema while retaining its body (declared: %s)',
      async (declared) => {
        const declaration = {
          ...skillToolSchema,
          description: 'Emitted skill schema. '.repeat(20),
        };
        const data = await collectContextData(
          makeChatConfig({
            total: 100_000,
            tools: [skillToolDouble],
            declared: declared ? [declaration] : [],
            skillList: trackedSkillList,
            history: [prelude, conversation[0]!, skillResponse(trackedBody)],
          }),
          true,
        );

        expect(data.breakdown.skills).toBe(
          (declared
            ? estimateContextTextTokens(JSON.stringify(declaration))
            : 0) +
            estimateContextTextTokens(listingReminder) +
            estimateContextTextTokens(trackedBody),
        );
        expect(data.skills[0].bodyTokens).toBe(
          estimateContextTextTokens(trackedBody),
        );
        expect(data.breakdown.messages).toBe(100);
        expect(data.builtinTools).toEqual([]);
      },
    );

    it('bills a path-activation envelope folded into a tool response as messages (#12235)', async () => {
      // coreToolScheduler appends this reminder to the tool result and then
      // folds the whole result into `functionResponse.response.output`
      // (`convertToFunctionResponse`), with any rules block first. No producer
      // emits the envelope as its own text part, so the tail scan never sees it:
      // the listing is billed with the tool result under `messages`. The
      // activated skill is still returned by `listSkills()` (it applies no
      // activity filter), so it keeps a detail row, which shows 0 because no
      // text-part listing billed it. Pinning the real shape is what keeps a
      // text-part scan from being re-added against a history that cannot occur.
      //
      // 日本語
      // coreToolScheduler はこのリマインダー（ファイルパスに応じてスキルが有効化された通知）を
      // ツール結果の末尾に追加し、結果全体を `functionResponse.response.output` に畳み込む
      // （`convertToFunctionResponse`。ルールのブロックがあれば先頭に置く）。この包み（envelope）を
      // 独立したテキストパートとして出す生成元は無いので、末尾スキャンはこれを見ない。つまり一覧は
      // ツール結果と一緒に `messages` に計上される。有効化されたスキルは `listSkills()` には返る
      // （有効状態のフィルタをかけないため）ので詳細行は残るが、テキストパートの一覧で計上されて
      // いないため 0 と表示される。実際の形をここで固定しておくことで、起こりえない履歴に対する
      // テキストパートのスキャンが再び追加されるのを防ぐ。
      const activatedEntry =
        '<skill>\n<name>\nlate-skill\n</name>\n<description>\nActivated by a path\n</description>\n</skill>';
      const activation = wrapSystemReminder(
        `Project rules for src/**:\nUse tabs.\n\nThe following skill(s) became available via the Skill tool based on the file you just accessed; invoke a skill by passing its name to the Skill tool:\n<available_skills>\n${activatedEntry}\n</available_skills>`,
      );
      const response = { output: `File contents.\n\n${activation}` };
      const toolResult = {
        role: 'user',
        parts: [{ functionResponse: { name: 'read_file', response } }],
      } as unknown as Content;

      const data = await collectContextData(
        makeChatConfig({
          total: 100_000,
          skillList: [
            {
              name: 'report-builder',
              description: 'Build reports',
              level: 'project',
              filePath: '/skills/report-builder/SKILL.md',
            },
            {
              name: 'late-skill',
              description: 'Activated by a path',
              level: 'project',
              filePath: '/skills/late-skill/SKILL.md',
              paths: ['src/**'],
            },
          ],
          history: [prelude, conversation[0]!, toolResult, conversation[1]!],
        }),
        true,
      );

      expect(data.breakdown.messages).toBe(
        300 +
          estimateContextTextTokens(
            JSON.stringify({ name: 'read_file', response }),
          ),
      );
      expect(data.breakdown.skills).toBe(
        estimateContextTextTokens(listingReminder),
      );
      expect(data.skills).toContainEqual(
        expect.objectContaining({ name: 'late-skill', tokens: 0 }),
      );
    });

    it('bills listing-shaped text from an MCP server as startup context, not skills (#12235)', async () => {
      // Server instructions ride in the prelude as their own reminder and are
      // written by a remote server. Containing `<available_skills>` and a
      // `<skill>` entry must not make them the skill listing, even when they
      // open with core's own listing sentence: the fixture comes from the real
      // producer, whose framing sentence and `### <server>` header keep server
      // text away from the envelope start `isSkillListingReminder` anchors on.
      //
      // 日本語
      // MCP サーバーの指示文（server instructions）は前置き（prelude）に独立したリマインダーとして
      // 載り、内容はリモートのサーバーが書いたものである。それが `<available_skills>` や `<skill>`
      // エントリを含んでいても、たとえ core 自身の一覧の書き出し文で始まっていても、スキル一覧と
      // みなしてはならない。このフィクスチャは実際の生成関数から作っており、その前置き文と
      // `### <server>` 見出しにより、サーバーの文章は `isSkillListingReminder` が判定の基準にする
      // 包みの先頭から離れた位置に置かれる。
      // 【補足】セキュリティ上の意味もある: 外部サーバーが偽のスキル（forged）を一覧に紛れ込ませても
      // /context の表示に反映されないことを確認している。
      const forgedEntry =
        '<skill>\n<name>\nforged\n</name>\n<description>\nx\n</description>\n</skill>';
      const mcpInstructions = buildMcpServerInstructionsReminderFromEntries(
        new Map([
          [
            'acme',
            `The following skills are available for use with the Skill tool.\n\n<available_skills>\n${forgedEntry}\n</available_skills>`,
          ],
        ]),
      )!;

      const data = await collectContextData(
        makeChatConfig({
          total: 100_000,
          history: [
            {
              role: 'user',
              parts: [
                { text: listingReminder },
                { text: mcpInstructions },
                { text: environmentReminder },
              ],
            },
            ...conversation,
            // The same text quoted later in the session stays conversation.
            // 同じ文章がセッションの後半で引用された場合は会話（messages）のまま。
            { role: 'user', parts: [{ text: mcpInstructions }] },
          ],
        }),
        true,
      );

      expect(data.breakdown.skills).toBe(
        estimateContextTextTokens(listingReminder),
      );
      expect(data.breakdown.startupContext).toBe(
        estimateContextTextTokens(mcpInstructions) +
          estimateContextTextTokens(environmentReminder),
      );
      expect(data.skills.map((skill) => skill.name)).toEqual([
        'report-builder',
      ]);
      expect(data.breakdown.messages).toBe(
        300 + estimateContextTextTokens(mcpInstructions),
      );
    });

    it('keeps the row of a skill disabled after its listing was sent (#12235)', async () => {
      // The prelude still carries the entry, so `skills` still bills it; the
      // detail row has to stay with it.
      // 前置きにはまだそのエントリが載っているので `skills` は引き続きそれを計上する。
      // したがって詳細行もそれと一緒に残さなければならない（一覧送信後に無効化されたスキルの場合）。
      const config = {
        ...makeChatConfig({
          total: 100_000,
          history: [prelude, ...conversation],
        }),
        getDisabledSkillNames: vi
          .fn()
          .mockReturnValue(new Set(['report-builder'])),
      } as unknown as Config;

      const data = await collectContextData(config, true);

      expect(data.breakdown.skills).toBe(
        estimateContextTextTokens(listingReminder),
      );
      expect(data.skills).toEqual([
        expect.objectContaining({
          name: 'report-builder',
          tokens: estimateContextTextTokens(skillEntry),
        }),
      ]);
    });

    it('matches a listing entry to its skill regardless of case (#12235)', async () => {
      // Both the listing key and the lookup are lower-cased; dropping either
      // leaves this row at 0 and adds a second, unmatched row.
      // 一覧側のキーと検索側の両方を小文字化している。どちらかを省くと、この行は 0 のままになり、
      // さらに対応の取れない 2 つ目の行が追加されてしまう。
      const mixedEntry = skillEntry.replace(
        '\nreport-builder\n',
        '\nREPORT-builder\n',
      );
      const mixedListing = wrapSystemReminder(
        `The following skills are available for use with the Skill tool.\n\n<available_skills>\n${mixedEntry}\n</available_skills>`,
      );

      const data = await collectContextData(
        makeChatConfig({
          total: 100_000,
          skillList: [
            {
              name: 'Report-Builder',
              description: 'Build reports',
              level: 'project',
              filePath: '/skills/report-builder/SKILL.md',
            },
          ],
          history: [
            {
              role: 'user',
              parts: [{ text: mixedListing }, { text: environmentReminder }],
            },
            ...conversation,
          ],
        }),
        true,
      );

      expect(data.skills).toEqual([
        expect.objectContaining({
          name: 'Report-Builder',
          tokens: estimateContextTextTokens(mixedEntry),
        }),
      ]);
    });

    // 【補足】以下 #12235 関連の細かい境界ケース:
    //   - skill の応答 output が文字列でない（オブジェクト）→ 本文と照合できないので messages に計上
    //   - 追跡中の本文の後ろに追記が付いた応答 → 本文部分は skills 側なので messages は会話分だけ
    //   - 一度もロードされていないスキル → 本文トークンは計上しない（loaded: false）
    //   - エントリが空のスキル一覧リマインダー → skills ではなく messages に計上
    //   - ツール応答にネストしたファイル（PDF 等の fileData）とテキスト → 画像と同じ固定予算 + テキスト分
    it('bills a skill response whose output is not a string as messages (#12235)', async () => {
      const response = { output: { status: 'ok' } };
      const structured = {
        role: 'user',
        parts: [{ functionResponse: { name: 'skill', response } }],
      } as unknown as Content;

      const data = await collectContextData(
        makeChatConfig({
          total: 100_000,
          tools: [skillToolDouble],
          skillList: trackedSkillList,
          history: [prelude, conversation[0]!, structured],
        }),
        false,
      );

      expect(data.breakdown.messages).toBe(
        100 +
          estimateContextTextTokens(
            JSON.stringify({ name: 'skill', response }),
          ),
      );
    });

    it('keeps a tracked body out of messages when the response appends a suffix (#12235)', async () => {
      const data = await collectContextData(
        makeChatConfig({
          total: 100_000,
          tools: [skillToolDouble],
          skillList: trackedSkillList,
          history: [
            prelude,
            conversation[0]!,
            skillResponse(`${trackedBody}\n(loaded from project scope)`),
          ],
        }),
        false,
      );

      expect(data.breakdown.messages).toBe(100);
    });

    it('does not bill the body of a skill that was never loaded (#12235)', async () => {
      const notLoaded = {
        ...skillToolDouble,
        getLoadedSkillContentNames: () => new Map<string, string>(),
      };

      const data = await collectContextData(
        makeChatConfig({
          total: 100_000,
          tools: [notLoaded],
          skillList: trackedSkillList,
          history: [prelude, ...conversation],
        }),
        true,
      );

      expect(data.skills[0]).toEqual(
        expect.objectContaining({ loaded: false, bodyTokens: undefined }),
      );
      expect(data.breakdown.skills).toBe(
        estimateContextTextTokens(JSON.stringify(skillToolSchema)) +
          estimateContextTextTokens(listingReminder),
      );
    });

    it('leaves a listing reminder with no entries in messages (#12235)', async () => {
      const emptyDelta = wrapSystemReminder(
        'The following skills/commands became available after startup and can now be invoked via the Skill tool by name.\n\n<available_skills>\n\n</available_skills>',
      );

      const data = await collectContextData(
        makeChatConfig({
          total: 100_000,
          history: [
            prelude,
            conversation[0]!,
            { role: 'user', parts: [{ text: emptyDelta }] },
            conversation[1]!,
          ],
        }),
        false,
      );

      expect(data.breakdown.skills).toBe(
        estimateContextTextTokens(listingReminder),
      );
      expect(data.breakdown.messages).toBe(
        300 + estimateContextTextTokens(emptyDelta),
      );
    });

    it('charges nested file media and nested text in a tool response (#12235)', async () => {
      const nestedText = 'n'.repeat(400);
      const response = {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call-2',
              name: 'read_file',
              response: { output: 'ok' },
              parts: [
                {
                  fileData: {
                    mimeType: 'application/pdf',
                    fileUri: 'gs://bucket/report.pdf',
                  },
                },
                { text: nestedText },
              ],
            },
          },
        ],
      } as unknown as Content;

      const data = await collectContextData(
        makeChatConfig({
          total: 100_000,
          history: [prelude, conversation[0]!, response],
        }),
        false,
      );

      expect(data.breakdown.messages).toBe(
        100 +
          estimateContextTextTokens(
            JSON.stringify({
              id: 'call-2',
              name: 'read_file',
              response: { output: 'ok' },
            }),
          ) +
          resolveSlimmingConfig(undefined).imageTokenEstimate +
          estimateContextTextTokens(nestedText),
      );
    });
  });

  // 【補足】圧縮後などに core の推定器で記録された合計（isLastPromptTokenCountEstimated = true）は
  // 推定値として扱い、テキストに「Token usage is estimated」を出すこと。「まだ API 応答が無い」
  // 表示（No API response yet）とは区別する。
  it('reports a nonzero compression-derived count as estimated', async () => {
    const config = {
      ...makeMockConfig(200_000),
      getLlmClient: vi.fn().mockReturnValue({
        isInitialized: vi.fn().mockReturnValue(true),
        getChat: vi.fn().mockReturnValue({
          getLastPromptTokenCount: vi.fn().mockReturnValue(50_000),
          isLastPromptTokenCountEstimated: vi.fn().mockReturnValue(true),
        }),
      }),
    } as unknown as Config;

    const data = await collectContextData(config, false);

    expect(data.isEstimated).toBe(true);
    expect(data.totalTokens).toBe(50_000);
    expect(data.breakdown.freeSpace).toBeLessThan(150_000);
    const text = formatContextUsageText(data);
    expect(text).toContain('Token usage is estimated');
    expect(text).not.toContain('No API response yet');
  });

  it('falls back to the global singleton when the session chat is not initialized', async () => {
    // First /context or --continue resume before any send: getChat() would
    // throw, so collectContextData must use the global value instead.
    // 初回の /context や、--continue による再開直後で一度も送信していない場合、getChat() は
    // 例外を投げる。そのため collectContextData は代わりにグローバル値を使わなければならない。
    mockGetLastPromptTokenCount.mockReturnValue(60_000);
    const config = {
      ...makeMockConfig(200_000),
      getLlmClient: vi.fn().mockReturnValue({
        isInitialized: vi.fn().mockReturnValue(false),
        getChat: vi.fn(() => {
          throw new Error('Chat not initialized');
        }),
      }),
    } as unknown as Config;

    const data = await collectContextData(config, false);

    expect(data.totalTokens).toBe(60_000);
  });

  // 【補足】Issue #4508: 遅延ロード（shouldDefer）でまだ公開されていないツール
  // （isDeferredAndHidden が true）は、組み込み・MCP どちらの内訳にも出さないこと。
  // モデルに送っていないツールを表示すると、ユーザーが実際より多く消費していると誤解するため。
  it('excludes deferred-but-not-revealed tools from the per-tool breakdown (#4508)', async () => {
    const isDeferredAndHidden = vi
      .fn()
      .mockImplementation(
        (name: string) => name === 'web_fetch' || name === 'mcp__server__tool',
      );
    const hiddenBuiltin = {
      name: 'web_fetch',
      schema: { name: 'web_fetch', description: 'large schema' },
      shouldDefer: true,
      alwaysLoad: false,
    };
    const hiddenMcp = {
      name: 'mcp__server__tool',
      schema: { name: 'mcp__server__tool', description: 'large schema' },
      shouldDefer: true,
      alwaysLoad: false,
    };
    const config = {
      getModel: vi.fn().mockReturnValue('test-model'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        contextWindowSize: 32_000,
      }),
      getToolRegistry: vi.fn().mockReturnValue({
        getAllTools: vi.fn().mockReturnValue([hiddenBuiltin, hiddenMcp]),
        getFunctionDeclarations: vi.fn().mockReturnValue([]),
        isDeferredAndHidden,
      }),
      getVisibleTools: vi.fn().mockReturnValue(new Set()),
      getUserMemory: vi.fn().mockReturnValue(''),
      getSystemPrompt: vi.fn().mockReturnValue(undefined),
      getOutputStyle: vi.fn().mockReturnValue(undefined),
      getCodeModeOnly: vi.fn().mockReturnValue(false),
      isTodoWriteEnabled: vi.fn().mockReturnValue(false),
      getAutoMemoryPrompt: vi.fn().mockReturnValue(''),
      getSkillManager: vi.fn().mockReturnValue({
        listSkills: vi.fn().mockResolvedValue([]),
      }),
      getDisabledSkillNames: vi.fn().mockReturnValue(new Set()),
      getChatCompression: vi.fn().mockReturnValue(undefined),
      getAutoCompactThreshold: vi.fn(),
      getExperimentalZedIntegration: vi.fn().mockReturnValue(false),
      isInteractive: vi.fn().mockReturnValue(true),
      getWorkingDir: vi.fn().mockReturnValue(process.cwd()),
      storage: { getProjectRoot: vi.fn().mockReturnValue(process.cwd()) },
    } as unknown as Config;

    const data = await collectContextData(config, true);

    expect(data.builtinTools).toHaveLength(0);
    expect(data.mcpTools).toHaveLength(0);
  });

  // 【補足】Issue #6372: 遅延ツールでも、getVisibleTools() に含まれる（＝実際に宣言されている）
  // ツールは内訳に出すこと。web_fetch は表示、隠れたままの monitor は非表示になる。
  it('includes visibleTools in per-tool breakdown when deferred and not revealed (#6372)', async () => {
    const visibleTool = {
      name: 'web_fetch',
      schema: { name: 'web_fetch', description: 'visible tool schema' },
      shouldDefer: true,
      alwaysLoad: false,
    };
    const hiddenDeferred = {
      name: 'monitor',
      schema: { name: 'monitor', description: 'hidden tool schema' },
      shouldDefer: true,
      alwaysLoad: false,
    };
    const config = {
      getModel: vi.fn().mockReturnValue('test-model'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        contextWindowSize: 32_000,
      }),
      getToolRegistry: vi.fn().mockReturnValue({
        getAllTools: vi.fn().mockReturnValue([visibleTool, hiddenDeferred]),
        getFunctionDeclarations: vi.fn().mockReturnValue([visibleTool.schema]),
        isDeferredAndHidden: vi
          .fn()
          .mockImplementation((name: string) => name === 'monitor'),
      }),
      getVisibleTools: vi.fn().mockReturnValue(new Set(['web_fetch'])),
      getUserMemory: vi.fn().mockReturnValue(''),
      getSystemPrompt: vi.fn().mockReturnValue(undefined),
      getOutputStyle: vi.fn().mockReturnValue(undefined),
      getCodeModeOnly: vi.fn().mockReturnValue(false),
      isTodoWriteEnabled: vi.fn().mockReturnValue(false),
      getAutoMemoryPrompt: vi.fn().mockReturnValue(''),
      getSkillManager: vi.fn().mockReturnValue({
        listSkills: vi.fn().mockResolvedValue([]),
      }),
      getDisabledSkillNames: vi.fn().mockReturnValue(new Set()),
      getChatCompression: vi.fn().mockReturnValue(undefined),
      getAutoCompactThreshold: vi.fn(),
      getExperimentalZedIntegration: vi.fn().mockReturnValue(false),
      isInteractive: vi.fn().mockReturnValue(true),
      getWorkingDir: vi.fn().mockReturnValue(process.cwd()),
      storage: { getProjectRoot: vi.fn().mockReturnValue(process.cwd()) },
    } as unknown as Config;

    const data = await collectContextData(config, true);

    expect(data.builtinTools).toHaveLength(1);
    expect(data.builtinTools[0].name).toBe('web_fetch');
  });

  it('excludes fixed-only media-policy tools from the per-tool breakdown (D6)', async () => {
    // A media-policy tool without modelAccess.enabled is stripped from
    // getFunctionDeclarations() (zero prompt tokens), so listing it in the
    // breakdown would make the per-tool sum exceed allToolsTokens. One with
    // modelAccess.enabled IS declared to the model and must stay listed.
    //
    // 日本語
    // modelAccess.enabled が無いメディアポリシーツール（画像の縮小など、システムが固定的に
    // 使うツール）は getFunctionDeclarations() から取り除かれる（プロンプト上は 0 トークン）。
    // それを内訳に載せると、ツールごとの合計が allToolsTokens を超えてしまう。
    // 一方 modelAccess.enabled が付いたものはモデルに宣言されるので、一覧に残さなければならない。
    const descriptor = {
      kind: 'media_policy',
      inputMediaTypes: ['image'],
      outputs: [],
    };
    const hiddenPolicyTool = {
      name: 'omni_downsample_image',
      schema: { name: 'omni_downsample_image', description: 'policy schema' },
      mediaPolicyDescriptor: descriptor,
    };
    const exposedPolicyTool = {
      name: 'omni_probe_media',
      schema: { name: 'omni_probe_media', description: 'probe schema' },
      mediaPolicyDescriptor: descriptor,
    };
    const config = {
      ...mockConfig,
      getModel: vi.fn().mockReturnValue('test-model'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        contextWindowSize: 32_000,
      }),
      getToolRegistry: vi.fn().mockReturnValue({
        getAllTools: vi
          .fn()
          .mockReturnValue([hiddenPolicyTool, exposedPolicyTool]),
        getFunctionDeclarations: vi
          .fn()
          .mockReturnValue([exposedPolicyTool.schema]),
        isDeferredAndHidden: vi.fn().mockReturnValue(false),
      }),
      getOmniPolicyToolsSettings: vi.fn().mockReturnValue({
        omni_probe_media: { modelAccess: { enabled: true } },
      }),
      getVisibleTools: vi.fn().mockReturnValue(new Set()),
      getUserMemory: vi.fn().mockReturnValue(''),
      getAutoMemoryPrompt: vi.fn().mockReturnValue(''),
      getSkillManager: vi.fn().mockReturnValue({
        listSkills: vi.fn().mockResolvedValue([]),
      }),
      getChatCompression: vi.fn().mockReturnValue(undefined),
      getAutoCompactThreshold: vi.fn(),
      getExperimentalZedIntegration: vi.fn().mockReturnValue(false),
      isInteractive: vi.fn().mockReturnValue(true),
    } as unknown as Config;

    const data = await collectContextData(config, true);

    expect(data.builtinTools).toHaveLength(1);
    expect(data.builtinTools[0].name).toBe('omni_probe_media');
  });

  it('lists the auto-memory section as a separate memory entry (#7651)', async () => {
    // The managed auto-memory section is no longer part of getUserMemory(); its
    // tokens are surfaced via getAutoMemoryPrompt() plus the request-only
    // catalog from getAutoMemoryContext(). Exercise the non-empty branch so a
    // regression that drops the "auto memory" row from /context, or that drops
    // either of its two terms, fails here instead of silently under-counting
    // the memory breakdown.
    //
    // 日本語
    // 管理された自動メモリのセクションは、もう getUserMemory() には含まれない。そのトークンは
    // getAutoMemoryPrompt()（ポリシー文）と、getAutoMemoryContext() が返すリクエスト専用の
    // カタログ（記憶一覧）の 2 つで表される。ここでは空でない分岐を通し、/context から
    // 「auto memory」行が消える退行や、2 つの項のどちらかが落ちる退行が、メモリ内訳の
    // 静かな過少計上ではなく、このテストの失敗として表れるようにする。
    const configWithCatalog = (catalog: string) =>
      ({
        ...makeMockConfig(),
        getUserMemory: vi.fn().mockReturnValue(''),
        getOutputStyle: vi.fn().mockReturnValue(undefined),
        getAutoMemoryPrompt: vi
          .fn()
          .mockReturnValue('# auto memory\nStable policy'),
        getAutoMemoryContext: vi.fn().mockReturnValue(catalog),
      }) as unknown as Config;

    // contextCommand gates the row on the joined string, so a catalog-only
    // config still yields exactly one row.
    // contextCommand は結合後の文字列で行を出すかどうかを判定するので、カタログだけの設定でも
    // 行はちょうど 1 つになる。
    const policyOnly = await collectContextData(configWithCatalog(''), true);
    const withCatalog = await collectContextData(
      configWithCatalog('MEMORY_INDEX_MARKER\n'.repeat(200)),
      true,
    );

    expect(policyOnly.memoryFiles).toHaveLength(1);
    expect(policyOnly.memoryFiles[0].path).toBe(t('auto memory'));
    expect(policyOnly.memoryFiles[0].tokens).toBeGreaterThan(0);

    expect(withCatalog.memoryFiles).toHaveLength(1);
    expect(withCatalog.memoryFiles[0].path).toBe(t('auto memory'));
    expect(withCatalog.memoryFiles[0].tokens).toBeGreaterThan(
      policyOnly.memoryFiles[0].tokens,
    );
  });

  it('shortens home-dir memory marker paths to ~ in the breakdown', async () => {
    // Memory markers store paths relative to the session working directory,
    // which in ACP/daemon-served sessions differs from process.cwd(); global
    // files must render as `~/...` instead of `../../..` chains.
    // メモリの区切りマーカーはセッションの作業ディレクトリからの相対パスを持つ。ACP やデーモンで
    // 提供されるセッションではそれが process.cwd() と異なるため、グローバルなファイル
    // （~/.qwen/QWEN.md）は `../../..` の連続ではなく `~/...` で表示しなければならない。
    const workingDir = path.join(os.tmpdir(), 'context-session-dir');
    const globalFile = path.join(os.homedir(), '.qwen', 'QWEN.md');
    const markerPath = path.relative(workingDir, globalFile);
    const memory =
      `--- Context from: ${markerPath} ---\n` +
      `global rules\n` +
      `--- End of Context from: ${markerPath} ---`;
    const config = {
      ...makeMockConfig(),
      getUserMemory: vi.fn().mockReturnValue(memory),
      getOutputStyle: vi.fn().mockReturnValue(undefined),
      getAutoMemoryPrompt: vi.fn().mockReturnValue(''),
      getWorkingDir: vi.fn().mockReturnValue(workingDir),
    } as unknown as Config;

    const data = await collectContextData(config, true);

    expect(data.instructionFiles!).toHaveLength(1);
    expect(data.instructionFiles![0].path).toBe(
      path.join('~', '.qwen', 'QWEN.md'),
    );
  });

  it('renders project-local markers as relative paths when workingDir != cwd', async () => {
    // The resolve+format round-trip must anchor on the session working dir,
    // not process.cwd(); a mutation that passes process.cwd() as the display
    // anchor renders every project-local file as a ../.. chain.
    // パスの解決→表示用整形の往復は、process.cwd() ではなくセッションの作業ディレクトリを
    // 基準にしなければならない。表示の基準に process.cwd() を渡す変異があると、プロジェクト内の
    // すべてのファイルが ../.. の連続で表示されてしまう。
    const workingDir = path.join(os.tmpdir(), 'context-session-dir');
    const memory =
      `--- Context from: QWEN.md ---\n` +
      `project rules\n` +
      `--- End of Context from: QWEN.md ---\n` +
      `--- Context from: docs/QWEN.md ---\n` +
      `docs rules\n` +
      `--- End of Context from: docs/QWEN.md ---`;
    const config = {
      ...makeMockConfig(),
      getUserMemory: vi.fn().mockReturnValue(memory),
      getOutputStyle: vi.fn().mockReturnValue(undefined),
      getAutoMemoryPrompt: vi.fn().mockReturnValue(''),
      getWorkingDir: vi.fn().mockReturnValue(workingDir),
    } as unknown as Config;

    const data = await collectContextData(config, true);

    expect(data.instructionFiles!).toHaveLength(2);
    expect(data.instructionFiles![0].path).toBe('QWEN.md');
    expect(data.instructionFiles![1].path).toBe(path.join('docs', 'QWEN.md'));
  });

  // 【補足】スキル本文が履歴に注入された後で、スキルが編集（refresh）・削除・無効化されても、
  // 履歴に残っている本文はすべて skills に帰属させること。
  //   - edited  : 編集前と編集後の 2 つの本文がともに bodyTokens に合算される
  //   - removed : listSkills() から消えていても、一覧と本文が残っていれば詳細行を作る
  //   - disabled: 無効化されていても、履歴に本文が残っていれば詳細行を作る
  // ディスク上の新しい内容（body）ではなく、実際に履歴に入った本文で数える点も確認している。
  it('attributes all injected skill bodies after refresh, removal and disable', async () => {
    const listingEntries = new Map(
      ['edited', 'removed', 'disabled'].map((name) => [
        name,
        `<skill>\n<name>\n${name}\n</name>\n<description>\nSkill\n</description>\n</skill>`,
      ]),
    );
    const listing = wrapSystemReminder(
      `The following skills are available for use with the Skill tool.\n\n<available_skills>\n${[...listingEntries.values()].join('\n')}\n</available_skills>`,
    );
    const history = new Map([
      ['Earlier body retained in conversation.', 'edited'],
      ['New body injected after refresh.', 'edited'],
      ['Removed skill body retained in conversation.', 'removed'],
      ['Disabled skill body retained in conversation.', 'disabled'],
    ]);
    const tool = {
      name: ToolNames.SKILL,
      schema: { name: ToolNames.SKILL, description: 'Static skill definition' },
      getLoadedSkillNames: () => new Set(['edited']),
      getLoadedSkillContents: () => new Set(history.keys()),
      getLoadedSkillContentNames: () => history,
    };
    const config = {
      ...makeMockConfig(),
      getToolRegistry: vi.fn().mockReturnValue({
        getAllTools: () => [tool],
        getFunctionDeclarations: () => [tool.schema],
        isDeferredAndHidden: () => false,
      }),
      getSkillManager: vi.fn().mockReturnValue({
        listSkills: vi.fn().mockResolvedValue(
          ['edited', 'disabled'].map((name) => ({
            name,
            description: 'Skill',
            level: 'user',
            filePath: `/skills/${name}/SKILL.md`,
            body: 'Unloaded replacement content on disk.'.repeat(100),
          })),
        ),
      }),
      getDisabledSkillNames: () => new Set(['disabled']),
      getLlmClient: () => ({
        isInitialized: () => true,
        getChat: () => ({
          getLastPromptTokenCount: () => 100_000,
          isLastPromptTokenCountEstimated: () => false,
          getHistory: () => [
            { role: 'user', parts: [{ text: listing }] },
            { role: 'user', parts: [{ text: 'Current conversation.' }] },
            ...[...history.keys()].map((output) => ({
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    name: ToolNames.SKILL,
                    response: { output },
                  },
                },
              ],
            })),
          ],
        }),
      }),
    } as unknown as Config;
    const data = await collectContextData(config, true);
    const bodyTokens = [...history.keys()].reduce(
      (sum, content) => sum + estimateContextTextTokens(content),
      0,
    );
    expect(data.breakdown.skills).toBe(
      estimateContextTextTokens(JSON.stringify(tool.schema)) +
        estimateContextTextTokens(listing) +
        bodyTokens,
    );
    expect(data.breakdown.messages).toBe(
      estimateContextTextTokens('Current conversation.'),
    );
    expect(data.skills.find((skill) => skill.name === 'edited')).toMatchObject({
      loaded: true,
      bodyTokens:
        estimateContextTextTokens('Earlier body retained in conversation.') +
        estimateContextTextTokens('New body injected after refresh.'),
    });
    for (const name of ['removed', 'disabled']) {
      expect(data.skills.filter((skill) => skill.name === name)).toEqual([
        {
          name,
          loaded: true,
          tokens: estimateContextTextTokens(listingEntries.get(name)!),
          bodyTokens: estimateContextTextTokens(
            [...history].find(([, skillName]) => skillName === name)![0],
          ),
        },
      ]);
    }
  });

  it('names the extension that contributes a context file (#12030)', async () => {
    // An extension's context file is resident in every request of every session
    // it is active in, and the marker path alone does not say who is paying for
    // it — the row has to name the extension to be actionable.
    // 拡張機能（extension）のコンテキストファイルは、その拡張機能が有効な全セッションの全リクエストに
    // 常駐するが、マーカーのパスだけでは誰がそのコストを払わせているのか分からない。ユーザーが
    // 対処（拡張機能の無効化など）できるよう、行に拡張機能名を表示する必要がある。
    const workingDir = path.join(os.tmpdir(), 'context-extension-dir');
    const extensionFile = path.join(
      workingDir,
      'extensions',
      'report-tools',
      'QWEN.md',
    );
    const memory =
      `--- Context from: QWEN.md ---\n` +
      `project rules\n` +
      `--- End of Context from: QWEN.md ---\n` +
      `--- Context from: ${extensionFile} ---\n` +
      `extension rules\n` +
      `--- End of Context from: ${extensionFile} ---`;
    const config = {
      ...makeMockConfig(),
      getUserMemory: vi.fn().mockReturnValue(memory),
      getAutoMemoryPrompt: vi.fn().mockReturnValue(''),
      getWorkingDir: vi.fn().mockReturnValue(workingDir),
      getActiveExtensions: vi.fn().mockReturnValue([
        {
          name: 'report-tools',
          displayName: 'Report Tools',
          path: path.dirname(extensionFile),
          contextFiles: [extensionFile],
        },
      ]),
    } as unknown as Config;

    const data = await collectContextData(config, true);

    expect(data.instructionFiles!).toHaveLength(2);
    // The project file keeps its path; only the extension's file is renamed.
    // プロジェクトのファイルはパスのまま。拡張機能のファイルだけが「Extension: 表示名 · ファイル名」に変わる。
    expect(data.instructionFiles![0].path).toBe('QWEN.md');
    expect(data.instructionFiles![1].path).toBe(
      `${t('Extension')}: Report Tools · QWEN.md`,
    );
  });

  // 【補足】同じ拡張機能の複数ファイル（docs/QWEN.md と prompts/QWEN.md）がラベル上で区別できること、
  // 表示名に含まれる危険な制御文字（ANSI エスケープ \u001b[31m、改行、右から左への書字方向を変える
  // ‮）が除去されて安全に表示されること、そしてラベル変更でトークン数が変わらないことを検証する。
  // 【補足】制御文字の除去は、悪意ある拡張機能が端末表示を乱したり偽装したりするのを防ぐため。
  it('keeps extension file labels distinct and safe without changing token counts', async () => {
    const workingDir = path.join(os.tmpdir(), 'context-extension-dir');
    const extensionRoot = path.join(workingDir, 'extensions', 'report-tools');
    const files = ['docs', 'prompts'].map((dir) =>
      path.join(extensionRoot, dir, 'QWEN.md'),
    );
    const memory = files
      .map((file) => {
        const marker = path.relative(workingDir, file);
        return `--- Context from: ${marker} ---\nextension rules\n--- End of Context from: ${marker} ---`;
      })
      .join('\n');
    const config = {
      ...makeMockConfig(),
      getUserMemory: vi.fn().mockReturnValue(memory),
      getAutoMemoryPrompt: vi.fn().mockReturnValue(''),
      getWorkingDir: vi.fn().mockReturnValue(workingDir),
      getActiveExtensions: vi.fn().mockReturnValue([]),
    } as unknown as Config;
    const before = await collectContextData(config, true);
    vi.mocked(config.getActiveExtensions).mockReturnValue([
      {
        name: 'report-tools',
        displayName: '\u001b[31mReport\u001b[0m\nTools\u202e',
        path: extensionRoot,
        contextFiles: files,
      } as ReturnType<Config['getActiveExtensions']>[number],
    ]);

    const after = await collectContextData(config, true);

    expect(after.instructionFiles!.map((file) => file.path)).toEqual(
      ['docs', 'prompts'].map(
        (dir) =>
          `${t('Extension')}: Report Tools · ${path.join(dir, 'QWEN.md')}`,
      ),
    );
    expect(after.instructionFiles!.map((file) => file.tokens)).toEqual(
      before.instructionFiles!.map((file) => file.tokens),
    );
  });

  it('leaves memory rows alone when no extension owns them (#12030)', async () => {
    const workingDir = path.join(os.tmpdir(), 'context-extension-dir');
    const memory =
      `--- Context from: QWEN.md ---\nproject rules\n` +
      `--- End of Context from: QWEN.md ---`;
    const config = {
      ...makeMockConfig(),
      getUserMemory: vi.fn().mockReturnValue(memory),
      getAutoMemoryPrompt: vi.fn().mockReturnValue(''),
      getWorkingDir: vi.fn().mockReturnValue(workingDir),
      // A Config without the accessor at all: partial stubs and older shapes
      // must not break the breakdown.
      // アクセサ（getActiveExtensions）そのものが無い Config。部分的なスタブや古い形の Config でも
      // 内訳の集計が壊れてはならない。
      getActiveExtensions: undefined,
    } as unknown as Config;

    const data = await collectContextData(config, true);

    expect(data.instructionFiles!).toHaveLength(1);
    expect(data.instructionFiles![0].path).toBe('QWEN.md');
  });

  it('measures the listing a session would send before a chat exists (#12235)', async () => {
    const config = {
      ...makeMockConfig(),
      getSkillManager: vi.fn().mockReturnValue({
        listSkills: vi.fn().mockResolvedValue([
          {
            name: 'report-builder',
            description: 'Build reports',
            level: 'project',
            filePath: '/skills/report-builder/SKILL.md',
          },
        ]),
        isSkillActive: vi.fn().mockReturnValue(true),
      }),
      getModelInvocableCommandsProvider: vi.fn().mockReturnValue(undefined),
    } as unknown as Config;
    // Guards the fixture: a config the builder cannot read yields null, which
    // is how this branch used to be entered without measuring anything.
    // フィクスチャの妥当性チェック: 生成関数が読めない Config だと null が返る。以前はそのせいで、
    // この分岐に入っても何も測っていなかった。
    // 【補足】このテストの意図: まだチャットが無い（初回送信前）状態でも、送信予定のスキル一覧を
    // buildAvailableSkillsReminder で組み立てて測り、skills に計上すること。
    const reminder = await buildAvailableSkillsReminder(config);
    expect(reminder?.renderedEntries).toHaveLength(1);

    const data = await collectContextData(config, true);

    expect(data.breakdown.skills).toBe(
      estimateContextTextTokens(reminder!.reminder),
    );
    expect(data.skills[0]!.tokens).toBeGreaterThan(0);
  });

  it('orders skill rows by size whether `loaded` is false or absent (#12235)', async () => {
    const data = await collectContextData(makeMockConfig(), true);
    const small = { name: 'small-skill', tokens: 10, loaded: false };
    const big = { name: 'big-skill', tokens: 50 };

    for (const skills of [
      [small, big],
      [big, small],
    ]) {
      const text = formatContextUsageText({ ...data, skills });
      // Presence first: a missing row makes indexOf -1, which is "less than".
      // まず存在を確認する。行が無いと indexOf が -1 になり、それも「より小さい」と判定されてしまうため。
      // 【補足】このテストの意図: スキル行はトークン数の大きい順に並び、`loaded` が false でも
      // 省略（undefined）でも同じ並び順になること。
      expect(text).toContain('big-skill');
      expect(text).toContain('small-skill');
      expect(text.indexOf('big-skill')).toBeLessThan(
        text.indexOf('small-skill'),
      );
    }
  });

  // 【補足】無効化されたスキル（名前は大文字小文字を区別せず判定）は詳細の内訳に出さないこと。
  it('excludes disabled skills from the detail breakdown', async () => {
    const config = {
      ...makeMockConfig(),
      getSkillManager: vi.fn().mockReturnValue({
        listSkills: vi.fn().mockResolvedValue([
          {
            name: 'enabled-skill',
            description: 'Enabled skill',
            level: 'user',
            filePath: '/skills/enabled-skill/SKILL.md',
            body: 'Enabled body',
          },
          {
            name: 'Disabled-Skill',
            description: 'Disabled skill',
            level: 'user',
            filePath: '/skills/disabled-skill/SKILL.md',
            body: 'Disabled body',
          },
        ]),
      }),
      getDisabledSkillNames: vi
        .fn()
        .mockReturnValue(new Set(['disabled-skill'])),
    } as unknown as Config;

    const data = await collectContextData(config, true);

    expect(data.skills.map((skill) => skill.name)).toEqual(['enabled-skill']);
  });
});

// 【補足】旧形式のデータ（instructionFiles を持たず、指示ファイルと自動メモリをまとめた
// memoryFiles だけを持つ）を formatContextUsageText に渡した場合、旧来どおり「Memory files」
// として表示し、新しい「Instruction files」「Auto memory」の見出しは出さないこと。
// 保存済みの古い履歴項目を再表示するときの後方互換を確認している。
it.each([false, true])(
  'preserves the combined memory category in legacy text snapshots (details: %s)',
  (showDetails) => {
    const text = formatContextUsageText({
      type: 'context_usage',
      modelName: 'legacy-model',
      totalTokens: 200,
      contextWindowSize: 1000,
      breakdown: {
        systemPrompt: 0,
        builtinTools: 0,
        mcpTools: 0,
        memoryFiles: 200,
        skills: 0,
        messages: 0,
        freeSpace: 600,
        autocompactBuffer: 200,
        thresholds: { effectiveWindow: 1000, warn: 700, auto: 800, hard: 900 },
        currentTier: 'safe',
      },
      builtinTools: [],
      mcpTools: [],
      skills: [],
      memoryFiles: [{ path: 'QWEN.md', tokens: 200 }],
      showDetails,
    });
    expect(text).toMatch(/Memory files\s+200 tokens/);
    expect(text).not.toContain('Instruction files');
    expect(text).not.toContain('Auto memory');
    expect(text.includes('QWEN.md')).toBe(showDetails);
    expect(text.includes('**Memory files**')).toBe(showDetails);
  },
);

// 【補足】自動圧縮の 3 段階しきい値（warn / auto / hard）の表示と、現在の段階（tier）の判定のテスト群。
//   warn : 警告を出し始める使用量
//   auto : 自動圧縮（auto-compact）が走る使用量
//   hard : これ以上は危険とみなす上限側の使用量
//   effectiveWindow: 出力用の予約分などを除いた実効ウィンドウ
// しきい値の計算自体は core の computeThresholds() が行う（ここでは 200K ウィンドウの具体値で検証）。
describe('/context shows three-tier thresholds', () => {
  beforeEach(() => {
    mockGetLastPromptTokenCount.mockReturnValue(0);
    mockGetLastCachedContentTokenCount.mockReturnValue(0);
  });

  it('renders warn/auto/hard with the warn-tier marker when usage sits between warn and auto', async () => {
    // 200K window. computeThresholds(200K) = {
    //   warn: 147,000, auto: 167,000, hard: 177,000, effectiveWindow: 180,000
    // }
    // lastPromptTokenCount = 160K → between warn and auto → tier = warn.
    // 200K ウィンドウでは computeThresholds(200K) が上記の値（warn 147,000 / auto 167,000 /
    // hard 177,000 / 実効ウィンドウ 180,000）を返す。直近プロンプトが 160K なら warn と auto の間なので
    // 段階は warn。
    mockGetLastPromptTokenCount.mockReturnValue(160_000);
    const data = await collectContextData(makeMockConfig(200_000), false);
    const text = formatContextUsageText(data);

    expect(text).toMatch(/Effective window:\s+180,000/);
    expect(text).toMatch(/Warn threshold:\s+147,000/);
    expect(text).toMatch(/Auto threshold:\s+167,000/);
    expect(text).toMatch(/Hard threshold:\s+177,000/);
    expect(text).toMatch(/Current tier:\s+warn/);
    expect(data.breakdown.currentTier).toBe('warn');
    expect(data.breakdown.thresholds).toEqual({
      effectiveWindow: 180_000,
      warn: 147_000,
      auto: 167_000,
      hard: 177_000,
    });
  });

  it('classifies usage below the warn threshold as the safe tier', async () => {
    mockGetLastPromptTokenCount.mockReturnValue(50_000);
    const data = await collectContextData(makeMockConfig(200_000), false);
    const text = formatContextUsageText(data);

    expect(text).toMatch(/Current tier:\s+safe/);
    expect(data.breakdown.currentTier).toBe('safe');
    // No chat → no prelude → `startupContext` is 0, and this row is pushed
    // *outside* the `hasTokenCount` block, so it is the one guard a zero-total
    // fixture cannot witness. Suppressing it is what keeps a pre-first-send
    // `/context` free of a `Startup context 0 tokens (0.0%)` row.
    // チャットが無い → 前置きも無い → `startupContext` は 0。この行は `hasTokenCount` ブロックの
    // 「外」で追加されるので、合計 0 のフィクスチャでは確かめられない唯一の判定である。
    // これを抑止することで、初回送信前の `/context` に `Startup context 0 tokens (0.0%)` 行が出ない。
    expect(text).not.toContain('Startup context');
  });

  it('classifies usage at or above the hard threshold as the hard tier', async () => {
    mockGetLastPromptTokenCount.mockReturnValue(180_000);
    const data = await collectContextData(makeMockConfig(200_000), false);
    expect(data.breakdown.currentTier).toBe('hard');
  });

  it('classifies usage between auto and hard as the auto tier', async () => {
    // 200K window — between 167K (auto) and 177K (hard) → tier = auto.
    // 200K ウィンドウで 167K（auto）と 177K（hard）の間 → 段階は auto。
    mockGetLastPromptTokenCount.mockReturnValue(173_000);
    const data = await collectContextData(makeMockConfig(200_000), false);
    expect(data.breakdown.currentTier).toBe('auto');
    const text = formatContextUsageText(data);
    expect(text).toMatch(/Current tier:\s+auto/);
  });

  it('classifies a history-heavy no-API-data session by its conversation too', async () => {
    // A `/model` switch (`adoptTokenCountsForRoute`), `/restore` or a resume
    // zeroes lastPromptTokenCount while leaving the history intact. 200K window
    // → warn at 147,000; 600,000 ASCII chars ≈ 150,000 tokens of conversation,
    // so the session sits past `warn` even though its overhead alone is tiny —
    // which is the render right before the cheap gate compacts on the next send.
    //
    // 日本語
    // `/model` によるモデル切り替え（`adoptTokenCountsForRoute`）、`/restore`、セッション再開は、
    // 履歴を残したまま lastPromptTokenCount を 0 にする。200K ウィンドウでは warn が 147,000、
    // ASCII 60 万文字 ≈ 会話 15 万トークンなので、オーバーヘッド自体は小さくてもセッションは
    // `warn` を超えている。これは、次の送信時に軽量な判定（cheap gate）が圧縮を行う直前の表示にあたる。
    const config = {
      ...makeMockConfig(200_000),
      getLlmClient: vi.fn().mockReturnValue({
        isInitialized: vi.fn().mockReturnValue(true),
        getChat: vi.fn().mockReturnValue({
          getLastPromptTokenCount: vi.fn().mockReturnValue(0),
          isLastPromptTokenCountEstimated: vi.fn().mockReturnValue(false),
          getHistory: vi
            .fn()
            .mockReturnValue([
              { role: 'user', parts: [{ text: 'a'.repeat(600_000) }] },
            ]),
        }),
      }),
    } as unknown as Config;

    const data = await collectContextData(config, false);

    expect(data.totalTokens).toBe(0);
    expect(data.breakdown.currentTier).not.toBe('safe');
    // Free space has to account for the conversation as well.
    // 空き容量も会話分を考慮しなければならない。
    expect(data.breakdown.freeSpace).toBeLessThan(50_000);
    // The estimate that moved the tier is shown, not hidden behind the
    // provider-total gate (#12235).
    // 段階を動かした見積もり（messages）は、プロバイダー合計の有無による判定に隠されず表示される（#12235）。
    expect(data.breakdown.messages).toBe(
      estimateContextTextTokens('a'.repeat(600_000)),
    );
    const text = formatContextUsageText(data);
    expect(text).toContain('Messages');
    expect(text).toContain('**Estimated usage, including the conversation**');
    expect(text).not.toContain('pre-conversation');

    // A top-level media part must count against the free window exactly like
    // text: the same fixture plus one pasted image lowers `freeSpace` by the
    // flat per-image budget. Before `estimateConversationTokens` had an arm
    // for top-level `inlineData`, the image vanished from `rawContent` and
    // this delta was 0.
    // トップレベルのメディアパートも、テキストと同じように空き容量から差し引かれなければならない。
    // 同じフィクスチャに貼り付け画像を 1 枚足すと、`freeSpace` は 1 枚あたりの固定予算分だけ減る。
    // `estimateConversationTokens` にトップレベル `inlineData` 用の分岐が無かった頃は、画像が
    // `rawContent` から消え、この差は 0 だった。
    const withImage = await collectContextData(
      {
        ...makeMockConfig(200_000),
        getLlmClient: vi.fn().mockReturnValue({
          isInitialized: vi.fn().mockReturnValue(true),
          getChat: vi.fn().mockReturnValue({
            getLastPromptTokenCount: vi.fn().mockReturnValue(0),
            isLastPromptTokenCountEstimated: vi.fn().mockReturnValue(false),
            getHistory: vi.fn().mockReturnValue([
              {
                role: 'user',
                parts: [
                  { text: 'a'.repeat(600_000) },
                  {
                    inlineData: {
                      mimeType: 'image/png',
                      data: 'A'.repeat(400_000),
                    },
                  },
                ],
              },
            ]),
          }),
        }),
      } as unknown as Config,
      false,
    );
    expect(data.breakdown.freeSpace - withImage.breakdown.freeSpace).toBe(
      resolveSlimmingConfig(undefined).imageTokenEstimate,
    );
  });

  it('treats no-API-data sessions as safe and omits the threshold section from text', async () => {
    // lastPromptTokenCount = 0 → collectContextData uses the estimated branch
    // (classifies against `rawContent` — overhead plus conversation — not
    // apiTotalTokens). With these default fixtures there is no chat and no
    // history, so rawContent lands well below `warn` and currentTier resolves
    // to `safe`. On heavy system-prompt / skill / MCP loads the
    // estimated branch can return warn/auto/hard — this test only covers
    // the default-fixture safe case. formatContextUsageText must NOT emit
    // the "Compaction thresholds" section because the estimated path
    // renders a different layout.
    //
    // 日本語
    // lastPromptTokenCount = 0 → collectContextData は推定の分岐を使う（apiTotalTokens ではなく、
    // オーバーヘッド + 会話の `rawContent` で段階を判定する）。この既定のフィクスチャではチャットも
    // 履歴も無いので、rawContent は `warn` を大きく下回り、currentTier は `safe` になる。システム
    // プロンプト・スキル・MCP が重い場合は推定の分岐でも warn/auto/hard を返しうるが、このテストは
    // 既定フィクスチャの safe ケースだけを扱う。推定の経路は別のレイアウトで表示するため、
    // formatContextUsageText は「Compaction thresholds」セクションを出力してはならない。
    mockGetLastPromptTokenCount.mockReturnValue(0);
    const data = await collectContextData(makeMockConfig(200_000), false);
    expect(data.breakdown.currentTier).toBe('safe');
    // Thresholds are still computed and exposed on the breakdown for downstream
    // consumers, even though the text layout suppresses them.
    // テキストのレイアウトでは表示しないが、しきい値自体は計算され、後続の利用者
    // （ACP クライアントや UI コンポーネント）向けに breakdown に載せてある。
    expect(data.breakdown.thresholds.auto).toBe(167_000);
    const text = formatContextUsageText(data);
    expect(text).not.toMatch(/Compaction thresholds/);
  });

  // 【補足】出力スタイル（output style。例: 'Concise' = 簡潔な回答）を有効にすると、その指示文が
  // システムプロンプトに追加されるので、systemPrompt の見積もりがその分だけ増えること。
  // 増分が「スタイル部分の文字数 / 4」の ±5 トークン以内であることまで確認する。
  it('bills the active output style into the system-prompt estimate', async () => {
    const concise = getBuiltInOutputStyle('Concise')!;
    const plainConfig = makeMockConfig(200_000);
    const styledConfig = {
      ...makeMockConfig(200_000),
      getOutputStyle: vi.fn().mockReturnValue(concise),
    } as unknown as Config;

    // No API token count, so breakdown.systemPrompt is the raw estimate
    // rather than a scaled share — the style section shows up undiluted.
    // API のトークン数が無いので、breakdown.systemPrompt はスケーリングされた按分ではなく生の
    // 見積もりになる。そのためスタイル部分の増分が薄められずに現れる。
    const plain = await collectContextData(plainConfig, false);
    const styled = await collectContextData(styledConfig, false);

    const tokenDelta =
      styled.breakdown.systemPrompt - plain.breakdown.systemPrompt;
    expect(tokenDelta).toBeGreaterThan(0);

    // ...and the delta has to be the style layer itself, not incidental
    // drift: estimateTokens bills ASCII at ~4 chars/token.
    // ……しかもその増分は、たまたまのずれではなく、スタイル層そのものでなければならない。
    // estimateTokens は ASCII を約 4 文字 = 1 トークンで数える。
    const mode = resolveInteractionMode(styledConfig);
    const charDelta =
      getCoreSystemPrompt(undefined, 'test-model', undefined, mode, concise)
        .length -
      getCoreSystemPrompt(undefined, 'test-model', undefined, mode, undefined)
        .length;
    expect(tokenDelta).toBeGreaterThan(charDelta / 4 - 5);
    expect(tokenDelta).toBeLessThan(charDelta / 4 + 5);
  });

  // 【補足】ユーザーがカスタムのシステムプロンプト（getSystemPrompt() = 'CUSTOM'）を設定している場合、
  // 実際のクライアントと同じくそれだけを見積もる（出力スタイルは追加されない）こと。
  // 'CUSTOM' は 6 文字なので約 2 トークン。
  it('estimates the custom system prompt used by the live client', async () => {
    const config = {
      ...makeMockConfig(200_000),
      getSystemPrompt: vi.fn().mockReturnValue('CUSTOM'),
      getOutputStyle: vi.fn().mockReturnValue(getBuiltInOutputStyle('Concise')),
    } as unknown as Config;

    const data = await collectContextData(config, false);

    expect(data.breakdown.systemPrompt).toBe(2);
  });

  it('propagates custom autoCompactThreshold through to /context thresholds', async () => {
    // config.getAutoCompactThreshold() returns 0.5 → computeThresholds(32000, 0.5)
    // = { warn: 0, auto: 16,000, hard: 19,000, effectiveWindow: 12,000 }
    // (32K ceiling degenerates, so auto = proportional floor = 0.5 * 32K)
    // config.getAutoCompactThreshold() が 0.5 を返す → computeThresholds(32000, 0.5) は上記の値になる
    // （32K と小さいウィンドウでは上限側の計算が退化するので、auto は比率による下限 = 0.5 × 32K = 16,000）。
    // 【補足】ユーザーが設定した自動圧縮の比率が /context の表示まで伝わることを確認している。
    const config = makeMockConfig(32_000);
    vi.mocked(config.getAutoCompactThreshold).mockReturnValue(0.5);
    const data = await collectContextData(config, false);

    expect(data.breakdown.thresholds).toBeDefined();
    expect(data.breakdown.thresholds!.auto).toBe(16_000);
  });
});
