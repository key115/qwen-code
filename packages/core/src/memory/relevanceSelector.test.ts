/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runSideQuery } from '../utils/sideQuery.js';
import type { Config } from '../config/config.js';
import type { ScannedAutoMemoryDocument } from './scan.js';
import { selectRelevantAutoMemoryDocumentsByModel } from './relevanceSelector.js';

// 【補足】このファイルの役割: relevanceSelector.ts の selectRelevantAutoMemoryDocumentsByModel の
// ユニットテスト。この関数は、メモリ文書の一覧（マニフェスト: パス・説明・キーワード）を
// 「サイドクエリ（本会話とは別の小さな LLM 呼び出し）」に渡し、ユーザーの問い合わせに役立つ
// メモリをモデルに選ばせる（リコール: recall）。本番の呼び出し元は recall.ts。
// runSideQuery（実際の LLM 呼び出し）はモックし、渡されたプロンプト・オプションと、
// 戻り値の検証（validate）・変換を検査する。

// 【補足】runSideQuery を完全にモック（LLM には接続しない）。各テストで戻り値を設定する。
vi.mock('../utils/sideQuery.js', () => ({
  runSideQuery: vi.fn(),
}));

// 【補足】テスト用のメモリ文書 2 件（ユーザースコープ / プロジェクトスコープ）。
// 他のテストはこれをスプレッド（`...docs[0]`）で複製し、一部フィールドだけ上書きして使う。
const docs: ScannedAutoMemoryDocument[] = [
  {
    scope: 'user',
    type: 'user',
    filePath: '/tmp/user.md',
    relativePath: 'user.md',
    filename: 'user.md',
    title: 'User Memory',
    description: 'User preferences',
    category: 'uncategorized',
    keywords: [],
    usageScenarios: [],
    body: '- User prefers terse responses.',
    mtimeMs: 1,
  },
  {
    scope: 'project',
    type: 'reference',
    filePath: '/tmp/reference.md',
    relativePath: 'reference.md',
    filename: 'reference.md',
    title: 'Reference Memory',
    description: 'Operational references',
    category: 'uncategorized',
    keywords: [],
    usageScenarios: [],
    body: '- Grafana dashboard: https://grafana.internal/d/api-latency',
    mtimeMs: 2,
  },
];

describe('selectRelevantAutoMemoryDocumentsByModel', () => {
  const mockConfig = {
    getFastModel: vi.fn().mockReturnValue(undefined),
  } as unknown as Config;

  beforeEach(() => {
    vi.resetAllMocks();
  });

  // 【補足】テスト用ヘルパー群:
  //   - SelectArgs / select: 第 1 引数 Config を固定した呼び出し短縮形。条件型 + infer で
  //     「先頭の Config を除いた残りの引数タプル型」を取り出している（Java には無い型レベル計算）
  //   - sideQueryOptions / promptText: runSideQuery に渡されたオプションとプロンプト本文を取り出す
  //   - expectRecallQuery: 用途（purpose）が 'auto-memory-recall' で temperature=0（決定的な出力）であることを確認
  type SelectArgs = Parameters<typeof selectRelevantAutoMemoryDocumentsByModel>;
  const select = (
    ...args: SelectArgs extends [Config, ...infer R] ? R : never
  ) => selectRelevantAutoMemoryDocumentsByModel(mockConfig, ...args);
  const sideQueryOptions = () => vi.mocked(runSideQuery).mock.calls[0]![1];
  const promptText = () => sideQueryOptions().contents[0]?.parts?.[0]?.text;
  const expectRecallQuery = () =>
    expect(runSideQuery).toHaveBeenCalledWith(
      mockConfig,
      expect.objectContaining({
        purpose: 'auto-memory-recall',
        config: { temperature: 0 },
      }),
    );
  // The selector's validate() runs on the chosen paths, as runSideQuery would.
  // （本物の runSideQuery と同様に、選ばれたパスに対してセレクターの validate() を実行する。）
  // 【補足】mockResolvedValue だと validate が走らないため、検証エラー経路を試すテストではこちらを使う。
  const selectorReturnsValidated = (selected: string[]) =>
    vi.mocked(runSideQuery).mockImplementation(async (_config, options) => {
      const result = { selected_memories: selected };
      const error = options.validate?.(result);
      if (error) throw new Error(error);
      return result;
    });

  // 【補足】モデルが返したファイルパスに対応する文書オブジェクトが返ることを検証（基本ケース）。
  it('returns documents chosen by the side-query selector', async () => {
    vi.mocked(runSideQuery).mockResolvedValue({
      selected_memories: ['/tmp/user.md'],
    });

    expect(await select('check preferences', docs, 2, [])).toEqual([docs[0]]);
    expectRecallQuery();
  });

  // 【補足】問い合わせが空白のみ、または文書が 0 件なら LLM を呼ばずに空配列を返す（無駄な API 呼び出しの回避）。
  it('returns an empty list for empty query or no docs', async () => {
    await expect(select('   ', docs, 2)).resolves.toEqual([]);
    await expect(select('hello', [], 2)).resolves.toEqual([]);
    expect(runSideQuery).not.toHaveBeenCalled();
  });

  // 【補足】呼び出し元の中断シグナル（AbortSignal）が、タイムアウト（30 秒）と
  // AbortSignal.any で合成されて runSideQuery に渡ることを検証する。呼び出し元で abort() すると
  // 合成シグナルも中断状態になる（ユーザーの Ctrl+C 等で LLM 呼び出しを止められる）。
  // vi.waitFor は条件が満たされるまで再試行するヘルパー（中断の伝播を待つ）。
  it('forwards caller abort signal to runSideQuery combined with timeout', async () => {
    const callerController = new AbortController();
    let capturedSignal: AbortSignal | undefined;

    vi.mocked(runSideQuery).mockImplementation(async (_config, opts) => {
      capturedSignal = opts.abortSignal;
      return { selected_memories: [] };
    });

    await select('check preferences', docs, 2, [], callerController.signal);

    expect(runSideQuery).toHaveBeenCalledTimes(1);
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal!.aborted).toBe(false);

    callerController.abort();

    await vi.waitFor(() => {
      expect(capturedSignal!.aborted).toBe(true);
    });
  });

  // 【補足】呼び出し元シグナルが無くても、タイムアウト用の AbortSignal は必ず渡されることを検証。
  it('uses timeout-only abort signal when no caller signal provided', async () => {
    vi.mocked(runSideQuery).mockResolvedValue({
      selected_memories: [],
    });

    await select('check preferences', docs, 2);

    expect(runSideQuery).toHaveBeenCalledWith(
      mockConfig,
      expect.objectContaining({
        abortSignal: expect.any(AbortSignal),
      }),
    );
  });

  // 【補足】システムプロンプトに「最近使ったツールのスキーマや失敗した呼び出し記録は選ばない、
  // ただし既知の落とし穴や回避策は選ぶ」旨が含まれ、ユーザープロンプトに最近使ったツール名が
  // 列挙されることを検証する。ライブのツール定義が正であり、古いメモリと矛盾させないため。
  it('tells the selector not to recall active tool schemas or failed calls', async () => {
    vi.mocked(runSideQuery).mockResolvedValue({
      selected_memories: [],
    });

    await select('read the ATA article', docs, 2, [
      'mcp__ata__article-list-query',
    ]);

    const options = sideQueryOptions();
    expect(options.systemInstruction).toContain(
      'parameter schemas, field mappings, guessed call formats, or failed-call transcripts',
    );
    expect(options.systemInstruction).toContain(
      'known gotchas, warnings, or confirmed workarounds',
    );
    expect(JSON.stringify(options.contents)).toContain(
      'Recently used tools: mcp__ata__article-list-query',
    );
  });

  // 【補足】マニフェストにはパス・説明・キーワードだけを載せ、利用シナリオ（usageScenarios）や
  // 本文（body）は載せないことを検証する。トークン節約と、本文を不要に外部モデルへ送らないため。
  it('adds compact keywords while keeping scenarios and bodies out of the selector manifest', async () => {
    vi.mocked(runSideQuery).mockResolvedValue({ selected_memories: [] });
    const metadataDoc = {
      ...docs[1]!,
      keywords: ['latency dashboard'],
      usageScenarios: ['Debugging latency'],
      body: 'SECRET MEMORY BODY',
    };

    await selectRelevantAutoMemoryDocumentsByModel(
      mockConfig,
      'latency',
      [metadataDoc],
      2,
    );

    const text =
      vi.mocked(runSideQuery).mock.calls[0]![1].contents[0]?.parts?.[0]?.text ??
      '';
    expect(text).toContain(metadataDoc.filePath);
    expect(text).toContain(metadataDoc.description);
    expect(text).toContain('keywords: latency dashboard');
    expect(text).not.toContain('Debugging latency');
    expect(text).not.toContain('SECRET MEMORY BODY');
  });

  // 【補足】キーワードは先頭 3 個までに制限され、改行などはサニタイズ（空白へ置換）されることを検証。
  // 改行を残すとマニフェストの 1 行 1 文書の形式が崩れ、プロンプトインジェクションの余地にもなる。
  it('limits selector metadata to three sanitized keywords', async () => {
    vi.mocked(runSideQuery).mockResolvedValue({ selected_memories: [] });
    const metadataDoc = {
      ...docs[1]!,
      keywords: ['one', 'two\nlines', 'three', 'four'],
    };

    await selectRelevantAutoMemoryDocumentsByModel(
      mockConfig,
      'find details',
      [metadataDoc],
      2,
    );

    const text =
      vi.mocked(runSideQuery).mock.calls[0]![1].contents[0]?.parts?.[0]?.text ??
      '';
    expect(text).toContain('keywords: one, two lines, three');
    expect(text).not.toContain('four');
  });

  // 【補足】it.each でパラメータ化テスト（Java の JUnit @ParameterizedTest に相当）。'%s' に
  // 各行の第 1 要素が入る。fast model の設定有無にかかわらず、セレクターは model を指定せず、
  // モデル選択を runSideQuery 側の既定に任せることを検証する（'model' キー自体が存在しない）。
  it.each([
    [
      'lets runSideQuery choose the default side-query model when fast model is configured',
      'fast-flash-model',
    ],
    [
      'lets runSideQuery fall back to its default when no fast model is configured',
      undefined,
    ],
  ])('%s', async (_title, fastModel) => {
    vi.mocked(mockConfig.getFastModel).mockReturnValue(fastModel);
    vi.mocked(runSideQuery).mockResolvedValue({
      selected_memories: ['reference.md'],
    });

    await select('check the latency dashboard', docs, 2);

    expectRecallQuery();
    expect('model' in (sideQueryOptions() as object)).toBe(false);
  });

  // 【補足】モデルが一覧に無いパスを返した場合、validate がエラーにして例外になることを検証（幻覚対策）。
  it('throws when selector returns unknown file paths', async () => {
    selectorReturnsValidated(['/tmp/unknown.md']);

    await expect(select('check memory', docs, 2)).rejects.toThrow(
      'Recall selector returned unknown file path',
    );
  });

  it('distinguishes docs with identical relativePath across scopes', async () => {
    // Dual-scope dedupe regression: `user/role.md` exists in both project and
    // user memory dirs. Keying by relativePath collapsed them; filePath must not.
    //
    // 日本語
    // 2 スコープ間の重複排除に関する回帰テスト: `user/role.md` がプロジェクトとユーザーの両方の
    // メモリディレクトリに存在する。relativePath をキーにすると 2 つが 1 つに潰れてしまっていた。
    // filePath（絶対パス）をキーにすれば潰れてはならない。
    const dualScopeDocs: ScannedAutoMemoryDocument[] = [
      {
        scope: 'project',
        type: 'user',
        filePath: '/qwen/projects/proj/memory/user/role.md',
        relativePath: 'user/role.md',
        filename: 'role.md',
        title: 'Project User',
        description: 'Project-scoped user note',
        category: 'uncategorized',
        keywords: [],
        usageScenarios: [],
        body: '- Project-specific.',
        mtimeMs: 1,
      },
      {
        scope: 'user',
        type: 'user',
        filePath: '/qwen/memories/user/role.md',
        relativePath: 'user/role.md',
        filename: 'role.md',
        title: 'Cross-Project User',
        description: 'User-scoped cross-project note',
        category: 'uncategorized',
        keywords: [],
        usageScenarios: [],
        body: '- Applies everywhere.',
        mtimeMs: 2,
      },
    ];
    vi.mocked(runSideQuery).mockResolvedValue({
      selected_memories: [
        '/qwen/projects/proj/memory/user/role.md',
        '/qwen/memories/user/role.md',
      ],
    });

    const result = await select('who is the user', dualScopeDocs, 5, []);

    expect(result).toHaveLength(2);
    expect(result.map((d) => d.filePath)).toEqual([
      '/qwen/projects/proj/memory/user/role.md',
      '/qwen/memories/user/role.md',
    ]);
  });

  // 【補足】マニフェストが UTF-8 で 25,000 バイト以内に収まることを検証する。
  // 説明文は「界」（3 バイト文字）511 個 + 絵文字（サロゲートペア）+ 'x' 2,000 個で、512 文字に
  // 切り詰められる。その際サロゲートペアの片割れ（上位サロゲート単独）が残らないこと（正規表現で確認）、
  // 'x' 部分が切り捨てられること、上限を超えた後方の文書（bounded-199）はマニフェストに載らないため
  // モデルが選んでも「unknown file path」で拒否されることを確認する。
  it('bounds the model manifest by UTF-8 bytes', async () => {
    const largeDocs = Array.from({ length: 200 }, (_, index) => ({
      ...docs[0],
      filePath: `/tmp/bounded-${index}.md`,
      relativePath: `bounded-${index}.md`,
      filename: `bounded-${index}.md`,
      description: `${'界'.repeat(511)}😀${'x'.repeat(2_000)}`,
      mtimeMs: index,
    }));
    selectorReturnsValidated(['/tmp/bounded-199.md']);

    await expect(select('semantic-only request', largeDocs, 5)).rejects.toThrow(
      'Recall selector returned unknown file path',
    );

    const manifest =
      (promptText() ?? '').split('Available memories:\n')[1] ?? '';
    expect(manifest).toContain('/tmp/bounded-0.md');
    expect(manifest).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(manifest).not.toContain('x');
    expect(Buffer.byteLength(manifest, 'utf8')).toBeLessThanOrEqual(25_000);
  });

  // 【補足】上限を超える文書が出ても走査を打ち切らず（break ではなく continue）、後続の
  // 収まる短い文書はマニフェストに載ることを検証する。
  it('keeps fitting documents after an overflowing manifest entry', async () => {
    const largeDocs = Array.from({ length: 16 }, (_, index) => ({
      ...docs[0],
      filePath: `/tmp/large-${index}.md`,
      description: '界'.repeat(512),
    }));
    const shortDoc = {
      ...docs[1],
      filePath: '/tmp/short-after-overflow.md',
      description: 'short',
    };
    selectorReturnsValidated([shortDoc.filePath]);

    await expect(
      select('check memory', [...largeDocs, shortDoc], 5),
    ).resolves.toEqual([shortDoc]);

    expect(promptText()).toContain(shortDoc.filePath);
    expect(promptText()).not.toContain('/tmp/large-15.md');
  });

  // 【補足】呼び出し元（recall.ts）は語彙一致の候補と最近の候補を交互に並べて渡す。
  // マニフェストがほぼ満杯でも、交互に並んだ最近の候補（最後の recent-19）が上限内に入り、
  // 選択可能であることを検証する。
  it('keeps interleaved recent candidates inside a full manifest', async () => {
    const lexicalDocs = Array.from({ length: 180 }, (_, index) => ({
      ...docs[0],
      filePath: `/tmp/lexical-${index}.md`,
      description: 'lexical candidate '.repeat(6),
    }));
    const recentDocs = Array.from({ length: 20 }, (_, index) => ({
      ...docs[1],
      filePath: `/tmp/recent-${index}.md`,
      description: 'recent candidate '.repeat(6),
    }));
    const candidates = lexicalDocs
      .slice(0, recentDocs.length)
      .flatMap((doc, index) => [doc, recentDocs[index]!]);
    candidates.push(...lexicalDocs.slice(recentDocs.length));
    const recentTarget = recentDocs.at(-1)!;
    selectorReturnsValidated([recentTarget.filePath]);

    await expect(
      select('common project query', candidates, 5),
    ).resolves.toEqual([recentTarget]);
  });

  // 【補足】先頭に置かれた語彙一致の候補が、後続の長い説明文の文書に押し出されず（starve されず）
  // マニフェストに必ず載ることを検証する（先頭から順に詰めるため）。
  it('does not let long descriptions starve lexical-first candidates', async () => {
    const longDocs = Array.from({ length: 20 }, (_, index) => ({
      ...docs[0],
      filePath: `/tmp/recent-${index}.md`,
      description: '界'.repeat(512),
    }));
    const lexicalDoc = {
      ...docs[1],
      filePath: '/tmp/lexical-target.md',
    };
    vi.mocked(runSideQuery).mockResolvedValue({
      selected_memories: [lexicalDoc.filePath],
    });

    await expect(
      select('find the lexical target', [lexicalDoc, ...longDocs], 5),
    ).resolves.toEqual([lexicalDoc]);

    expect(promptText()).toContain(lexicalDoc.filePath);
  });
});
