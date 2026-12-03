/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: tool-result-budget.ts の applyToolResultBudget() の単体テスト。
// この関数は圧縮パイプライン（pipeline.ts）の前段で毎回実行され、1 件のユーザーメッセージに含まれる
// ツール結果（tool_result）の合計が 200,000 文字を超えたら、大きい結果から全文をディスクに保存して
// 履歴上は「For full output see: <パス>」付きの短いプレビューに置き換える。
// ツール結果は 3 状態で扱われる:
//   - fresh       : 今回初めて評価する結果 → 予算評価・置き換えの対象
//   - frozen      : 以前評価して「置き換えない」と決めた結果 → 以後も変更しない
//   - mustReapply : 以前置き換えた結果 → 保存済みの置き換え文字列を毎回再適用する
// 判断を固定するのは、過去メッセージの内容が変わるとプロンプトキャッシュ（prompt cache）が無効になるため。
// テストは実際の一時ディレクトリへの保存を伴い、保存失敗時の扱いも検証する。

import {
  testProviderModelResolution,
  testModelProviderManager,
} from './provider-test-helpers.js';

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getContentBlocks, isToolResultBlock } from './message-types.js';
import type { Message } from './message-types.js';
import type { ToolResultBlockParam } from '../protocol/transcript/message.js';
import { makeUser, makeAssistant } from './test-helpers.js';
import { DEFAULT_COMPRESSION_CONFIG } from './config.js';
import { applyToolResultBudget } from './tool-result-budget.js';
import { SHELL_TOOL_NAME } from '../tools/tool-names.js';
import { formatUnpersistedToolOutput } from '../utils/fileUtils.js';
import { createEmptyCompressionPipelineState } from './state-store.js';
import type { CompressionStageContext } from './types.js';

const tempDirs: string[] = [];

// 【補足】メッセージの index 番目のブロックを tool_result として取り出す。無ければ例外
// （メッセージは中国語で「第 index 個のツール結果がありません」）。
function getToolResult(message: Message, index: number) {
  const block = getContentBlocks(message)[index];
  if (!block || !isToolResultBlock(block)) {
    throw new Error(`缺少第 ${index} 个工具结果`);
  }
  return block;
}

function makeTempDir(): string {
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'compression-v2-budget-'),
  );
  tempDirs.push(tempDir);
  return tempDir;
}

afterEach(() => {
  for (const tempDir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

// 【補足】applyToolResultBudget に渡す圧縮ステージのコンテキストを作る。
// 重要なのは config.storage.getProjectTempDir()（切り詰めた全文の保存先の基準ディレクトリ）と
// sessionScopeId（保存先サブディレクトリ名に使われる）、getTruncateToolOutputThreshold（プレビューの長さ）。
// state は空の永続状態（replacementDecisions と seenFunctionResponseIds）で、テスト中に書き換わる様子を検証する。
function createContext(tempDir: string): CompressionStageContext {
  return {
    input: {
      modelProviderManager: testModelProviderManager(),
      modelResolution: testProviderModelResolution('test-model'),
      history: [],
      requestPrefixMessages: [],
      promptTokenCount: 0,
      promptId: 'prompt-1',
      force: false,
      trigger: 'auto',
      autoCompactTracking: { consecutiveFailures: 0 },
      config: {
        getCompressionConfig: () => DEFAULT_COMPRESSION_CONFIG,
        getNextCompressionTruncationId: () => 1,
        getTruncateToolOutputThreshold: () => 120,
        getSessionId: () => 'session-main',
        storage: {
          getProjectTempDir: () => tempDir,
        },
      } as unknown as CompressionStageContext['input']['config'],
      target: 'main',
      rootSessionId: 'root-session-main',
      sessionScopeId: 'session-main',
    },
    state: createEmptyCompressionPipelineState(),
    boundary: {
      startIndex: 0,
      prefixContents: [],
      contents: [],
      source: 'initial_history',
    },
    fullHistory: [],
    workingHistory: [],
  };
}

describe('applyToolResultBudget', () => {
  // 【補足】ディスク保存が繰り返し失敗した場合と、その後回復した場合の挙動を確認する。
  // 1. 保存先 'tool-outputs' と同名のファイルを置いてディレクトリ作成を失敗させる
  // 2. 約 5 万文字 × 5 件（合計 25 万文字）の並列ツール結果（以前保存できなかった「フォールバック」形式の出力）を用意
  // 3. 2 回実行しても履歴は変わらず（同じ参照を返す）、置き換え判断も記録されない。
  //    置き換え候補に選ばれた結果は「評価済み」にしない＝次回の再試行対象として残る（seen が 5 件未満）
  // 4. 邪魔なファイルを消して再実行すると保存に成功し、置き換えが記録され、5 件すべて評価済みになる
  // 5. 元の履歴オブジェクトは一度も変更されていない
  it('preserves parallel fallback results on repeated persistence failure and retries after recovery', async () => {
    const tempDir = makeTempDir();
    const context = createContext(tempDir);
    const blockedPath = path.join(tempDir, 'tool-outputs');
    fs.writeFileSync(blockedPath, 'block directory creation');
    const blocks: ToolResultBlockParam[] = Array.from({ length: 5 }, (_, i) => ({
      type: 'tool_result',
      tool_use_id: `fallback-${i}`,
      content: formatUnpersistedToolOutput('x'.repeat(96_000), 50_000),
      is_error: false,
    }));
    const history: Message[] = [makeUser(blocks)];

    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await applyToolResultBudget(history, context)).toBe(history);
      expect(context.state.replacementDecisions).toEqual({});
      // At least one selected result must remain eligible for retry.
      // 選ばれた結果のうち少なくとも 1 つは、再試行の対象として残っていなければならない。
      expect(context.state.seenFunctionResponseIds.length).toBeLessThan(5);
    }

    fs.unlinkSync(blockedPath);
    const recovered = await applyToolResultBudget(history, context);
    expect(recovered).not.toBe(history);
    expect(
      Object.keys(context.state.replacementDecisions).length,
    ).toBeGreaterThan(0);
    expect(context.state.seenFunctionResponseIds).toHaveLength(5);
    expect(getContentBlocks(history[0])).toEqual(blocks);
  });

  // 【補足】同じメッセージ内の 3 件（各 15 万文字）のうち、a だけ保存に失敗させる。
  // 保存に成功した b は置き換えて判断を記録し、失敗した a は元の内容のまま・評価済みにもせず（次回再試行できる）残す。
  // ＝1 件の失敗が他の兄弟（sibling）結果の処理を巻き込まないことを確認する。
  // ツール名が分からない（対応する tool_use が無い）ので保存ファイル名は 'unknown_tool_<id>.txt' になる。
  it('commits successful saves while preserving a sibling whose file cannot be written', async () => {
    const tempDir = makeTempDir();
    const context = createContext(tempDir);
    // mkdir succeeds, but writeFile fails because the destination is a directory.
    // mkdir は成功するが、書き込み先（unknown_tool_a.txt）が既にディレクトリなので writeFile は失敗する。
    const outputDir = path.join(tempDir, 'tool-outputs', 'session-session-main');
    const blockedFile = path.join(outputDir, 'unknown_tool_a.txt');
    fs.mkdirSync(blockedFile, { recursive: true });
    const history: Message[] = [
      makeUser(['a', 'b', 'c'].map((id) => ({
        type: 'tool_result' as const,
        tool_use_id: id,
        content: id.repeat(150_000),
        is_error: false,
      }))),
    ];

    const result = await applyToolResultBudget(history, context);
    const blocks = getContentBlocks(result[0]) as ToolResultBlockParam[];
    expect(blocks[0].content).toBe('a'.repeat(150_000));
    expect(blocks[1].content).toContain('For full output see:');
    expect(
      fs.readFileSync(path.join(outputDir, 'unknown_tool_b.txt'), 'utf8'),
    ).toBe('b'.repeat(150_000));
    expect(context.state.replacementDecisions['a']).toBeUndefined();
    expect(context.state.seenFunctionResponseIds).not.toContain('a');
    expect(context.state.replacementDecisions['b']).toBe(blocks[1].content);
  });

  // 【補足】予算超過の結果がプレビューに置き換わり、置き換え文字列が replacementDecisions に記録され、
  // 評価済み ID にも入ることを確認する（次回以降は mustReapply として同じ置き換えが再適用される）。
  it('truncates tool results within a single message when over per-message budget', async () => {
    const tempDir = makeTempDir();
    const context = createContext(tempDir);
    // 250K chars exceeds the 200K per-message budget
    // 25 万文字は 1 メッセージあたりの予算 20 万文字を超える
    const huge = 'x'.repeat(250_000);
    const history: Message[] = [
      makeAssistant([
        {
          type: 'tool_use',
          id: 'resp-1',
          name: SHELL_TOOL_NAME,
          input: {},
        },
      ]),
      makeUser([
        {
          type: 'tool_result',
          tool_use_id: 'resp-1',
          content: huge,
          is_error: false,
        },
      ]),
    ];

    const result = await applyToolResultBudget(history, context);
    const block = getToolResult(result[1], 0);

    expect(typeof block.content).toBe('string');
    expect(block.content).toContain('For full output see:');
    expect(block.content).not.toBe(huge);
    expect(context.state.replacementDecisions['resp-1']).toBe(block.content);
    expect(context.state.seenFunctionResponseIds).toContain('resp-1');
  });

  // 【補足】予算内なら置き換えないが、「評価済み（＝以後 frozen）」としては記録されることを確認する。
  it('does not truncate results under the per-message budget', async () => {
    const tempDir = makeTempDir();
    const context = createContext(tempDir);
    // 150K chars is under the 200K per-message budget
    // 15 万文字は 1 メッセージあたりの予算 20 万文字に収まる
    const moderate = 'x'.repeat(150_000);
    const history: Message[] = [
      makeAssistant([
        {
          type: 'tool_use',
          id: 'resp-1',
          name: SHELL_TOOL_NAME,
          input: {},
        },
      ]),
      makeUser([
        {
          type: 'tool_result',
          tool_use_id: 'resp-1',
          content: moderate,
          is_error: false,
        },
      ]),
    ];

    const result = await applyToolResultBudget(history, context);
    const block = getToolResult(result[1], 0);

    expect(block.content).toBe(moderate);
    expect(context.state.replacementDecisions['resp-1']).toBeUndefined();
    expect(context.state.seenFunctionResponseIds).toContain('resp-1');
  });

  // 【補足】content が配列（テキスト＋画像＋テキスト）の場合、最初のテキストをプレビューに置き換え、
  // 2 つ目以降のテキストは削除し、画像ブロックはそのまま残すことを確認する。
  it('preserves image parts when truncating oversized text content', async () => {
    const tempDir = makeTempDir();
    const context = createContext(tempDir);
    const image = {
      type: 'image' as const,
      source: {
        type: 'base64' as const,
        media_type: 'image/png',
        data: 'image-data',
      },
    };
    const history: Message[] = [
      makeAssistant([
        {
          type: 'tool_use',
          id: 'resp-image',
          name: SHELL_TOOL_NAME,
          input: {},
        },
      ]),
      makeUser([
        {
          type: 'tool_result',
          tool_use_id: 'resp-image',
          content: [
            { type: 'text', text: 'x'.repeat(250_000) },
            image,
            { type: 'text', text: 'trailing text' },
          ],
          is_error: false,
        },
      ]),
    ];

    const result = await applyToolResultBudget(history, context);
    const block = getToolResult(result[1], 0);

    expect(block.content).toEqual([
      {
        type: 'text',
        text: expect.stringContaining('For full output see:'),
      },
      image,
    ]);
  });

  // 【補足】テスト名（中国語）の意味: 「凍結（Object.freeze）されたセッション内容を切り詰めるとき、
  // キャッシュ用メタデータを保持し、元の結果を変更しない」。確認すること:
  // 1. 置き換え後のテキストブロックにも cache_control（プロンプトキャッシュの区切り指定）が引き継がれる
  // 2. 画像ブロックは同じ参照のまま
  // 3. 新しい content 配列が作られ、元の配列・テキストブロックは変更されない（凍結済みなので変更すると例外になる）
  it('截断冻结的会话内容时保留缓存元数据且不修改原始结果', async () => {
    const context = createContext(makeTempDir());
    const cache_control = Object.freeze({
      type: 'ephemeral' as const,
      ttl: '1h',
    });
    const text = Object.freeze({
      type: 'text' as const,
      text: 'x'.repeat(250_000),
      cache_control,
    });
    const image = Object.freeze({
      type: 'image' as const,
      source: Object.freeze({
        type: 'url' as const,
        url: 'https://example.test/image.png',
      }),
      cache_control,
    });
    const content = Object.freeze([text, image]);
    const history = [
      makeAssistant([
        {
          type: 'tool_use',
          id: 'cached-result',
          name: SHELL_TOOL_NAME,
          input: {},
        },
      ]),
      makeUser([
        {
          type: 'tool_result',
          tool_use_id: 'cached-result',
          content,
          is_error: false,
        },
      ]),
    ];
    const result = await applyToolResultBudget(history, context);
    const block = getContentBlocks(result[1])[0];
    if (block.type !== 'tool_result' || typeof block.content === 'string') {
      throw new Error('应保留结构化工具结果');
    }
    expect(block.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('For full output see:'),
      cache_control,
    });
    expect(block.content[1]).toBe(image);
    expect(block.content).not.toBe(content);
    expect(content[0]).toBe(text);
    expect(text.text).toHaveLength(250_000);
  });

  // 【補足】画像だけのツール結果は、base64 文字列が 25 万文字あっても予算計算に含めない（テキスト部分のみが対象）。
  // 画像をテキストのプレビューに置き換えると画像そのものが失われるため。
  it('does not budget image-only tool results by base64 character size', async () => {
    const tempDir = makeTempDir();
    const context = createContext(tempDir);
    const imageContent = [
      {
        type: 'image' as const,
        source: {
          type: 'base64' as const,
          media_type: 'image/png',
          data: 'x'.repeat(250_000),
        },
      },
    ];
    const history: Message[] = [
      makeAssistant([
        {
          type: 'tool_use',
          id: 'resp-image-only',
          name: SHELL_TOOL_NAME,
          input: {},
        },
      ]),
      makeUser([
        {
          type: 'tool_result',
          tool_use_id: 'resp-image-only',
          content: imageContent,
          is_error: false,
        },
      ]),
    ];

    const result = await applyToolResultBudget(history, context);
    const block = getToolResult(result[1], 0);

    expect(block.content).toEqual(imageContent);
    expect(
      context.state.replacementDecisions['resp-image-only'],
    ).toBeUndefined();
  });

  // 【補足】予算はメッセージ（ターン）ごとに独立している。履歴全体の合計（30 万文字）で判定しないことを確認する。
  it('evaluates messages independently — each turn has its own budget', async () => {
    const tempDir = makeTempDir();
    const context = createContext(tempDir);
    // Two turns each with 150K — both under per-message 200K budget
    // 2 ターンそれぞれ 15 万文字 — どちらも 1 メッセージあたりの予算 20 万文字に収まる
    const turn1 = 'A'.repeat(150_000);
    const turn2 = 'B'.repeat(150_000);
    const history: Message[] = [
      makeAssistant([
        { type: 'tool_use', id: 'resp-1', name: 'cmd', input: {} },
      ]),
      makeUser([
        {
          type: 'tool_result',
          tool_use_id: 'resp-1',
          content: turn1,
          is_error: false,
        },
      ]),
      makeAssistant([
        { type: 'tool_use', id: 'resp-2', name: 'cmd', input: {} },
      ]),
      makeUser([
        {
          type: 'tool_result',
          tool_use_id: 'resp-2',
          content: turn2,
          is_error: false,
        },
      ]),
    ];

    const result = await applyToolResultBudget(history, context);
    const block1 = getToolResult(result[1], 0);
    const block2 = getToolResult(result[3], 0);

    // Both should be untouched — each is under the per-message budget
    // どちらも変更されないはず — それぞれが 1 メッセージあたりの予算内に収まっている
    expect(block1.content).toBe(turn1);
    expect(block2.content).toBe(turn2);
  });

  // 【補足】以前の判断で置き換え済み（replacementDecisions にある）の結果は、内容が小さくても
  // 保存済みの置き換え文字列を再適用する。前回と同じ送信内容を再現してプロンプトキャッシュを保つため。
  it('reuses frozen replacement decisions across runs (mustReapply)', async () => {
    const tempDir = makeTempDir();
    const context = createContext(tempDir);
    const placeholder = 'placeholder output';
    context.state.replacementDecisions['resp-frozen'] = placeholder;
    // Also mark as seen so it's recognized as mustReapply
    // 評価済みにも入れておき、mustReapply（置き換えの再適用対象）として認識されるようにする
    context.state.seenFunctionResponseIds.push('resp-frozen');

    const history: Message[] = [
      makeAssistant([
        {
          type: 'tool_use',
          id: 'resp-frozen',
          name: SHELL_TOOL_NAME,
          input: {},
        },
      ]),
      makeUser([
        {
          type: 'tool_result',
          tool_use_id: 'resp-frozen',
          content: 'original output that should be replaced',
          is_error: false,
        },
      ]),
    ];

    const result = await applyToolResultBudget(history, context);
    const block = getToolResult(result[1], 0);
    expect(block.content).toBe(placeholder);
  });

  // 【補足】以前「置き換えない」と判断した結果（frozen）は、後から切り詰められないことを確認する。
  // 過去に送った内容を変えるとプロンプトキャッシュが無効になるため。
  it('freezes previously-seen-but-not-replaced results (prompt cache protection)', async () => {
    const tempDir = makeTempDir();
    const context = createContext(tempDir);
    // Mark resp-seen as seen but NOT in replacementDecisions → frozen state
    // resp-seen を評価済みにするが replacementDecisions には入れない → frozen（固定）状態
    context.state.seenFunctionResponseIds.push('resp-seen');

    // 120K is under 200K budget alone, but even if budget were tight,
    // frozen results should never be truncated.
    // 12 万文字は単独では予算 20 万文字に収まるが、たとえ予算が厳しくても、
    // frozen の結果は決して切り詰めてはならない。
    const content = 'x'.repeat(120_000);
    const history: Message[] = [
      makeAssistant([
        { type: 'tool_use', id: 'resp-seen', name: 'cmd', input: {} },
      ]),
      makeUser([
        {
          type: 'tool_result',
          tool_use_id: 'resp-seen',
          content,
          is_error: false,
        },
      ]),
    ];

    const result = await applyToolResultBudget(history, context);
    const block = getToolResult(result[1], 0);

    // Should remain untouched — frozen results are not eligible for truncation
    // 変更されないはず — frozen の結果は切り詰めの対象外
    expect(block.content).toBe(content);
    expect(context.state.replacementDecisions['resp-seen']).toBeUndefined();
  });

  // 【補足】並列ツールの結果が合計で予算を超えたとき、大きい方（16 万文字）だけを置き換えれば
  // 残り 9 万文字で予算内に収まるので、小さい方は変更しないことを確認する（置き換え件数を最小にする）。
  it('selects the largest fresh result first when parallel results exceed budget', async () => {
    const tempDir = makeTempDir();
    const context = createContext(tempDir);
    const larger = 'L'.repeat(160_000);
    const smaller = 'S'.repeat(90_000);
    // Together: 250K > 200K budget. Larger should be truncated first.
    // 合計 25 万文字 > 予算 20 万文字。大きい方から先に切り詰められるべき。
    const history: Message[] = [
      makeAssistant([
        {
          type: 'tool_use',
          id: 'resp-small',
          name: SHELL_TOOL_NAME,
          input: {},
        },
        {
          type: 'tool_use',
          id: 'resp-large',
          name: SHELL_TOOL_NAME,
          input: {},
        },
      ]),
      makeUser([
        {
          type: 'tool_result',
          tool_use_id: 'resp-small',
          content: smaller,
          is_error: false,
        },
        {
          type: 'tool_result',
          tool_use_id: 'resp-large',
          content: larger,
          is_error: false,
        },
      ]),
    ];

    const result = await applyToolResultBudget(history, context);
    const smallBlock = getToolResult(result[1], 0);
    const largeBlock = getToolResult(result[1], 1);

    expect(smallBlock.content).toBe(smaller);
    expect(typeof largeBlock.content).toBe('string');
    expect(largeBlock.content).toContain('For full output see:');
    expect(largeBlock.content).not.toBe(larger);
    expect(context.state.replacementDecisions['resp-large']).toBe(
      largeBlock.content,
    );
    expect(context.state.replacementDecisions['resp-small']).toBeUndefined();
    // Both should be in seenIds
    // 両方とも評価済み ID に入っているはず
    expect(context.state.seenFunctionResponseIds).toContain('resp-small');
    expect(context.state.seenFunctionResponseIds).toContain('resp-large');
  });

  // 【補足】予算超過でも frozen の結果には手を付けず、fresh の結果だけを置き換えの候補にすることを確認する。
  it('only truncates fresh candidates, not frozen ones, when over budget', async () => {
    const tempDir = makeTempDir();
    const context = createContext(tempDir);
    // Mark resp-old as seen (frozen) — it was kept in a previous round
    // resp-old を評価済み（frozen）にする — 前回のラウンドで残すと判断されたもの
    context.state.seenFunctionResponseIds.push('resp-old');

    const frozenContent = 'F'.repeat(120_000);
    const freshContent = 'N'.repeat(120_000);
    // Together: 240K > 200K. But resp-old is frozen → only resp-new can be truncated.
    // 合計 24 万文字 > 20 万文字。ただし resp-old は frozen なので → 切り詰められるのは resp-new だけ。
    const history: Message[] = [
      makeAssistant([
        { type: 'tool_use', id: 'resp-old', name: 'cmd', input: {} },
        { type: 'tool_use', id: 'resp-new', name: 'cmd', input: {} },
      ]),
      makeUser([
        {
          type: 'tool_result',
          tool_use_id: 'resp-old',
          content: frozenContent,
          is_error: false,
        },
        {
          type: 'tool_result',
          tool_use_id: 'resp-new',
          content: freshContent,
          is_error: false,
        },
      ]),
    ];

    const result = await applyToolResultBudget(history, context);
    const oldBlock = getToolResult(result[1], 0);
    const newBlock = getToolResult(result[1], 1);

    // Frozen result stays intact
    // frozen の結果はそのまま残る
    expect(oldBlock.content).toBe(frozenContent);
    expect(context.state.replacementDecisions['resp-old']).toBeUndefined();

    // Fresh result is truncated
    // fresh の結果は切り詰められる
    expect(newBlock.content).toContain('For full output see:');
    expect(context.state.replacementDecisions['resp-new']).toBe(
      newBlock.content,
    );
  });

  // 【補足】変更が無ければ元の配列と同じ参照を返す。呼び出し側（pipeline.ts）は参照比較だけで
  // 「変化なし」を判定でき、無駄な再計算や保存を省ける。
  it('returns the same array reference when no changes are needed', async () => {
    const tempDir = makeTempDir();
    const context = createContext(tempDir);
    const history: Message[] = [
      makeUser([
        {
          type: 'tool_result',
          tool_use_id: 'resp-1',
          content: 'small output',
          is_error: false,
        },
      ]),
    ];

    const result = await applyToolResultBudget(history, context);
    expect(result).toBe(history);
  });
});
