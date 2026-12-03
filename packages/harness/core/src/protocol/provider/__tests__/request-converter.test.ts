/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { cloneUsage } from '../empty-usage.js';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { runLogger } from '../../../utils/runLogger.js';
import {
  convertMessages,
  ensureToolResultPairing,
  normalizeMessagesForAPI,
  NON_VISION_IMAGE_PLACEHOLDER,
} from '../request-converter.js';
import { UNPARSED_TOOL_INPUT } from '../tool-input.js';
import { prependUserContext } from '../../../prompts/context-injection.js';
import type {
  ModelStreamAssistantMessage,
  ModelStreamMessage,
  ModelStreamToolCall,
  ModelStreamToolResultContent,
  ModelStreamToolResultMessage,
} from '../../../provider/modelStreamRequest.js';
import type {
  Message,
  UserMessage,
  AssistantMessage,
  AttachmentMessage,
  ImageBlockParam,
} from '../../transcript/message.js';
import {
  EDIT_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  READ_FILE_TOOL_NAME,
} from '../../../tools/tool-names.js';

// 【補足】このファイルの役割: packages/harness/core/src/protocol/provider/request-converter.ts のテスト。
// request-converter は、セッション履歴をモデル API（LLM プロバイダー）へ送るリクエスト用メッセージに
// 整える「送信直前の変換層」で、主に 2 段階に分かれる:
// 1. normalizeMessagesForAPI(Message[]): 保存されている実行時の履歴（transcript の Message。user /
//    assistant / attachment など）を、標準リクエスト形式 ModelStreamMessage[]（role: system / user /
//    assistant / tool）へ変換する。思考ブロックの整理、隣接ユーザーメッセージの結合、添付の展開、
//    system-reminder の折り込み、画像の検証などを行う。
// 2. convertMessages(ModelStreamMessage[]): 送信直前の最終整形。ツール呼び出しと結果の対応付け修復
//    （ensureToolResultPairing）→ 非対応画像の置換 → 1 リクエストあたりの画像数制限 →
//    プロンプトキャッシュのブレークポイント（cacheControl）付与。
// 呼び出し元の例: packages/harness/core/src/event-bus/llm/request-preparation-helpers.ts、
// core/forkedAgent.ts、compression-v2/boundary.ts など。
// ここが壊れると、プロバイダーが 400 エラーでリクエストを拒否してセッションが進まなくなったり、
// プロンプトキャッシュが効かずコストが増えたりするため、境界ケースを細かくテストしている。
// テスト名の多くは中国語なので、各テストの直前に日本語で意図を補っている。
// ---------------------------------------------------------------------------
// Helper: extract messages by role
// ヘルパー: ロール（role）ごとにメッセージを取り出す
// ---------------------------------------------------------------------------

// 【補足】role が一致するメッセージだけを返す。`(m): m is Extract<...>` は型ガード（type predicate）で、
// 戻り値の型も「そのロールのメッセージ型」に絞り込まれる（Extract はユニオン型から条件に合う型を抜き出す
// ユーティリティ型）。Java のように instanceof でキャストし直す必要がなくなる。
function byRole<R extends ModelStreamMessage['role']>(
  msgs: ModelStreamMessage[],
  role: R,
): Array<Extract<ModelStreamMessage, { role: R }>> {
  return msgs.filter(
    (m): m is Extract<ModelStreamMessage, { role: R }> => m.role === role,
  );
}

// 【補足】content が文字列でもブロック配列でも、常に「ブロックの配列」として扱えるよう正規化する。
// メッセージが無ければ例外（「標準リクエストメッセージが存在するはず」）でテストを失敗させる。
function blocks(message: ModelStreamMessage | undefined) {
  if (!message) throw new Error('应存在标准请求消息');
  return typeof message.content === 'string'
    ? [{ type: 'text' as const, text: message.content }]
    : message.content;
}

// 【補足】index 番目のブロックがテキストであることを確かめ、その文字列を返す
// （テキストでなければ「指定位置に標準テキストブロックが出力されるはず」という例外）。
function textAt(message: ModelStreamMessage | undefined, index = 0): string {
  const block = blocks(message)[index];
  if (block?.type !== 'text') throw new Error('应在指定位置输出标准文本块');
  return block.text;
}

// 【補足】ツール呼び出し（toolCalls）付きの assistant メッセージ（送信用の標準形）を作る。
function assistantCalls(
  toolCalls: readonly ModelStreamToolCall[],
  content: ModelStreamAssistantMessage['content'] = [],
): ModelStreamAssistantMessage {
  return { role: 'assistant', content, toolCalls };
}

// 【補足】ツール呼び出し 1 件を作る。arguments は JSON 文字列のまま（モデルが返した形）で持つ。
function call(
  id: string,
  name = 'Bash',
  argumentsJson = '{}',
): ModelStreamToolCall {
  return { id, name, arguments: argumentsJson };
}

// 【補足】role: 'tool' のツール結果メッセージを作る。toolCallId で対応する呼び出しを指す。
function toolResult(
  toolCallId: string,
  content: ModelStreamToolResultContent,
): ModelStreamToolResultMessage {
  return { role: 'tool', toolCallId, content };
}

/**
 * The reported failure mode: the provider numbers tool_call ids per response, so
 * `Bash_0` comes back on every turn already paired with its result.
 *
 * `idFor` lets a test occupy a range of the suffixes the rewrite would generate.
 *
 * 日本語
 * 報告された障害パターン: プロバイダーが tool_call の ID をレスポンスごとに採番し直すため、
 * 毎ターン `Bash_0` が（その結果と対になった状態で）返ってくる。
 *
 * `idFor` を使うと、ID 書き換えで生成されるはずのサフィックスの範囲を、テスト側で先に埋めておける。
 * 【補足】turns 回分の「assistant のツール呼び出し + その結果」を並べた履歴を作る。
 */
function buildReusedIdHistory(
  turns: number,
  idFor: (turn: number) => string = () => 'Bash_0',
): ModelStreamMessage[] {
  return Array.from({ length: turns }, (_, turn) => {
    const id = idFor(turn);
    return [
      assistantCalls([call(id, 'Bash', JSON.stringify({ turn }))]),
      toolResult(id, `output-${turn}`),
    ];
  }).flat();
}

/**
 * Two turns reusing id `call`, where the second turn's results also contain an
 * upstream id shaped like one the rewrite generates (`call_dup2`).
 *
 * 日本語
 * 2 つのターンが同じ ID `call` を再利用し、さらに 2 ターン目の結果に、書き換えで生成されるのと
 * 同じ形の上流 ID（`call_dup2`）も含まれている履歴。
 * 【補足】書き換え後の ID が、偶然同名の古い結果を誤って「自分の結果」として拾わないかを試すために使う。
 */
function buildCollidingOrphanHistory(
  secondTurnResults: readonly ModelStreamToolResultMessage[],
): ModelStreamMessage[] {
  return [
    assistantCalls([call('call')]),
    toolResult('call', 'first'),
    assistantCalls([call('call')]),
    toolResult('call_dup2', 'stale orphan'),
    ...secondTurnResults,
  ];
}

// ===========================================================================
// ensureToolResultPairing
// ensureToolResultPairing: ツール呼び出し（tool_use）と結果（tool_result）の対応付けの修復
// ===========================================================================

// 【補足】ensureToolResultPairing は convertMessages の最初に呼ばれる。OpenAI 互換などの API は
// 「tool_calls を持つ assistant の直後に、すべての呼び出し ID に対応する tool メッセージが並ぶ」ことを要求し、
// 欠けたり、ID が重複したり、対応しない結果があったりするとリクエスト全体を拒否する。
// ストリームの中断やプロバイダーの ID 採番の癖で履歴が崩れても送信できるよう、次を修復する:
// - 結果が欠けた呼び出し → 中断エラーの合成結果（isError: true）を補う
// - ターンをまたいで重複した ID → `<id>_dup2` のように一意な ID へ書き換える
// - 同じターン内の重複呼び出し・重複結果・どの呼び出しにも対応しない結果 → 削除する
describe('ensureToolResultPairing', () => {
  // 【補足】正しく対になっている呼び出しと結果は何も変えずにそのまま返す。
  it('保留已配对的标准调用和结果', () => {
    const messages = [
      assistantCalls([call('tu-1', 'read')]),
      toolResult('tu-1', 'ok'),
    ];
    expect(ensureToolResultPairing(messages)).toEqual(messages);
  });

  // 【補足】結果が無いまま次のユーザー入力が来た場合、ユーザー入力の前に中断エラー結果を差し込む。
  // （ユーザーメッセージ自体は同じオブジェクトのまま = toBe で同一参照を確認）
  it('在后续用户输入之前补齐中断结果', () => {
    const user: ModelStreamMessage = {
      role: 'user',
      content: [{ type: 'text', text: 'continue' }],
    };
    const result = ensureToolResultPairing([
      assistantCalls([call('tu-orphan', 'shell')]),
      user,
    ]);
    expect(result).toHaveLength(3);
    expect(result[1]).toMatchObject({
      role: 'tool',
      toolCallId: 'tu-orphan',
      isError: true,
    });
    expect(result[2]).toBe(user);
  });

  // 【補足】履歴の最後が結果待ちの呼び出しでも、独立した中断結果メッセージを作る。
  it('为末尾调用创建独立的中断结果消息', () => {
    const result = ensureToolResultPairing([
      assistantCalls([call('tu-last', 'write')]),
    ]);
    expect(result).toHaveLength(2);
    expect(result[1]).toMatchObject({
      role: 'tool',
      toolCallId: 'tu-last',
      isError: true,
    });
  });

  // 【補足】同じターンで一部の結果だけ届いている場合、補った中断結果は既存の結果より前に置く。
  // 実装側のコメントによれば、キャッシュの前方一致（prefix）と既存の中断事実の順序を保つため。
  it('将缺失结果放在本轮已有结果之前', () => {
    const existing = toolResult('tu-a', 'ok');
    const result = ensureToolResultPairing([
      assistantCalls([call('tu-a'), call('tu-b')]),
      existing,
    ]);
    expect(byRole(result, 'tool')).toEqual([
      {
        role: 'tool',
        toolCallId: 'tu-b',
        isError: true,
        content: [
          {
            type: 'text',
            text: 'Error: tool execution was interrupted (stream truncated)',
          },
        ],
      },
      existing,
    ]);
  });

  // 【補足】ツール呼び出しを含まない文字列本文のメッセージはそのまま残す。
  it('保留不含调用的字符串消息', () => {
    const messages: ModelStreamMessage[] = [
      { role: 'assistant', content: 'just text' },
      { role: 'user', content: 'reply' },
    ];
    expect(ensureToolResultPairing(messages)).toEqual(messages);
  });

  // 【補足】結果を補っても、文字列本文のユーザー入力をブロック配列（混合コンテンツ）に変換しない。
  it('补齐结果不将纯文本用户输入转换为混合内容', () => {
    const result = ensureToolResultPairing([
      assistantCalls([call('tu-x', 'shell')]),
      { role: 'user', content: 'plain string' },
    ]);
    expect(result[1]).toMatchObject({
      role: 'tool',
      toolCallId: 'tu-x',
      isError: true,
    });
    expect(result[2]).toEqual({ role: 'user', content: 'plain string' });
  });

  // 【補足】Object.freeze で凍結した入力を渡し、関数が入力を書き換えない（新しい配列を返す）ことを確認する。
  // 凍結オブジェクトへの書き込みは strict モードで例外になるため、隠れた副作用を確実に検出できる。
  it('不修改冻结的消息、调用和用户内容', () => {
    const originalUserContent = Object.freeze([
      Object.freeze({ type: 'text' as const, text: 'continue' }),
    ]);
    const assistant = Object.freeze(
      assistantCalls(Object.freeze([Object.freeze(call('tu-mut', 'shell'))])),
    );
    const user = Object.freeze({
      role: 'user' as const,
      content: originalUserContent,
    });
    const messages = Object.freeze([assistant, user]);
    const saved = structuredClone(messages);
    const result = ensureToolResultPairing(messages);
    expect(result[1]).toMatchObject({
      role: 'tool',
      toolCallId: 'tu-mut',
      isError: true,
    });
    expect(result[2]).toBe(user);
    expect(messages).toEqual(saved);
    expect(user.content).toBe(originalUserContent);
  });

  // -- Pass 1: Deduplicate tool_use IDs --
  // -- パス 1: tool_use ID の重複排除 --

  // 【補足】ターンをまたいで同じ ID が出たら、2 回目以降を `tu-dup_dup2` のように書き換える。
  // 引数・本文・本物の結果はそのまま保ち、結果の toolCallId も同じ新 ID に揃える。元の配列は変更しない。
  it('跨轮重写重复 ID 并保留参数、正文和真实结果', () => {
    const messages = [
      assistantCalls(
        [call('tu-dup', 'read', '{"v":1}')],
        [{ type: 'text', text: 'first turn' }],
      ),
      toolResult('tu-dup', 'result-1'),
      assistantCalls([call('tu-dup', 'read', '{"v":2}')]),
      toolResult('tu-dup', 'result-2'),
    ];
    const saved = structuredClone(messages);
    const result = ensureToolResultPairing(messages);
    expect(byRole(result, 'assistant')).toEqual([
      assistantCalls(
        [call('tu-dup', 'read', '{"v":1}')],
        [{ type: 'text', text: 'first turn' }],
      ),
      assistantCalls([call('tu-dup_dup2', 'read', '{"v":2}')]),
    ]);
    expect(byRole(result, 'tool')).toEqual([
      toolResult('tu-dup', 'result-1'),
      toolResult('tu-dup_dup2', 'result-2'),
    ]);
    expect(messages).toEqual(saved);
  });

  // 【補足】書き換え後の ID（call_dup2）が、偶然同じ名前を持つ古い孤立結果（'stale orphan'）を
  // 自分の結果として取り込まないこと。結果の対応付けは「そのターンで届いた元の ID（call）」で行うため、
  // call_dup2 という名前の結果は孤立結果として削除される。本物の結果が無ければ中断エラー結果が補われる。
  it.each([true, false])(
    '重写后的 ID 不会认领碰撞的孤立结果（真实结果：%s）',
    (hasResult) => {
      const result = ensureToolResultPairing(
        buildCollidingOrphanHistory(
          hasResult ? [toolResult('call', 'real second result')] : [],
        ),
      );
      expect(byRole(result, 'assistant')[1].toolCalls?.[0].id).toBe(
        'call_dup2',
      );
      const repaired = byRole(result, 'tool');
      expect(repaired).toHaveLength(2);
      expect(repaired[1]).toMatchObject({
        role: 'tool',
        toolCallId: 'call_dup2',
      });
      if (hasResult)
        expect(repaired[1]).toEqual(
          toolResult('call_dup2', 'real second result'),
        );
      else expect(repaired[1].isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain('stale orphan');
    },
  );

  // 【補足】プロバイダーが毎ターン `Bash_0` を返す（レスポンスごとに採番する）場合でも、
  // 4 ターン分の ID がすべて一意になり、各ターンの引数と結果の対応が崩れないこと。
  it('按响应复用调用 ID 时仍保留每轮参数和结果', () => {
    const result = ensureToolResultPairing(buildReusedIdHistory(4));
    expect(result).toHaveLength(8);
    const assistants = byRole(result, 'assistant');
    const tools = byRole(result, 'tool');
    const ids = assistants.flatMap(
      (message) => message.toolCalls?.map((entry) => entry.id) ?? [],
    );
    expect(new Set(ids).size).toBe(4);
    for (let turn = 0; turn < 4; turn++) {
      expect(assistants[turn].toolCalls?.[0].arguments).toBe(
        JSON.stringify({ turn }),
      );
      expect(tools[turn]).toEqual(toolResult(ids[turn], `output-${turn}`));
    }
  });

  // 【補足】履歴が伸びても（3 ターン → 5 ターン、結果の到着前 → 到着後）、書き換え済み部分の結果が変わらないこと。
  // プロンプトキャッシュはリクエスト先頭からの一致で効くため、毎回同じ前半部分を生成し続ける必要がある。
  it('历史增长和结果到达后保留稳定的重写前缀', () => {
    const shortRun = ensureToolResultPairing(buildReusedIdHistory(3));
    expect(
      ensureToolResultPairing(buildReusedIdHistory(5)).slice(
        0,
        shortRun.length,
      ),
    ).toEqual(shortRun);
    const settled = buildCollidingOrphanHistory([toolResult('call', 'second')]);
    expect(
      byRole(ensureToolResultPairing(settled.slice(0, 3)), 'assistant')[1]
        .toolCalls,
    ).toEqual(
      byRole(ensureToolResultPairing(settled), 'assistant')[1].toolCalls,
    );
  });

  // 【補足】サフィックス探索の効率を検証する。`Bash_0_dup2`〜`Bash_0_dup101` が既に使われている状態で、
  // 5 回の書き換えは `dup102`〜`dup106` になる。さらに 2 回目の候補 `dup103` を Set.has で調べるのが
  // 1 回だけ（毎回 dup2 から走査し直さない）ことを、Set.prototype.has をスパイ（vi.spyOn）して数えている。
  // 長いセッションで書き換えのたびに全範囲を走査すると O(n^2) になるのを防ぐため。
  // finally の mockRestore で、他のテストにスパイが残らないようにしている。
  it('后缀探测跳过已占用区间且不重复扫描', () => {
    const occupied = 100;
    const rewrites = 5;
    const messages = [
      ...buildReusedIdHistory(1),
      ...buildReusedIdHistory(occupied, (turn) => `Bash_0_dup${turn + 2}`),
      ...buildReusedIdHistory(rewrites),
    ];
    const secondPick = `Bash_0_dup${occupied + 3}`;
    const spy = vi.spyOn(Set.prototype, 'has');
    try {
      const result = ensureToolResultPairing(messages);
      const probes = spy.mock.calls.filter(
        ([value]) => value === secondPick,
      ).length;
      expect(
        byRole(result, 'assistant')
          .flatMap((message) => message.toolCalls ?? [])
          .slice(-rewrites)
          .map((entry) => entry.id),
      ).toEqual(
        Array.from(
          { length: rewrites },
          (_, index) => `Bash_0_dup${occupied + 2 + index}`,
        ),
      );
      expect(probes).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】同一ターン内で同じ ID の呼び出しが 2 つあれば最初だけ、結果も最初に一致したものだけを残す。
  // 先頭の孤立結果や、どの呼び出しにも対応しない結果は削除するが、ユーザー本文は捨てない。
  it('只保留本轮首个调用和首个匹配结果，不丢弃用户正文', () => {
    const first = call('tu-x', 'read', '{"v":1}');
    const user: ModelStreamMessage = { role: 'user', content: 'continue' };
    const result = ensureToolResultPairing([
      toolResult('head-orphan', 'discard'),
      assistantCalls(
        [first, call('tu-x', 'read', '{"v":2}')],
        [{ type: 'text', text: 'some text' }],
      ),
      toolResult('tu-x', 'first'),
      toolResult('tu-x', 'duplicate'),
      toolResult('stale', 'discard'),
      user,
    ]);
    expect(result).toEqual([
      assistantCalls([first], [{ type: 'text', text: 'some text' }]),
      toolResult('tu-x', 'first'),
      user,
    ]);
  });

  // 【補足】重複排除・孤立結果の削除・欠落結果の補完が組み合わさるケース:
  // 2 ターン目の tu-dup は tu-dup_dup2 に書き換わり、tu-new には中断結果が（既存結果より前に）補われ、
  // どの呼び出しにも対応しない tu-ghost は削除される。
  it('合并去重、孤立结果删除和缺失结果补齐', () => {
    const result = ensureToolResultPairing([
      assistantCalls([call('tu-dup')]),
      toolResult('tu-dup', 'v1'),
      toolResult('tu-ghost', 'stale'),
      assistantCalls([call('tu-dup'), call('tu-new')]),
      toolResult('tu-dup', 'v2'),
    ]);
    expect(byRole(result, 'tool')).toEqual([
      toolResult('tu-dup', 'v1'),
      {
        role: 'tool',
        toolCallId: 'tu-new',
        isError: true,
        content: [
          {
            type: 'text',
            text: 'Error: tool execution was interrupted (stream truncated)',
          },
        ],
      },
      toolResult('tu-dup_dup2', 'v2'),
    ]);
  });

  // 【補足】複数の呼び出しに対する結果は、別々のメッセージのまま順序どおりに残す。
  it('保留不同调用的独立结果消息与顺序', () => {
    const messages = [
      assistantCalls([call('tu-a'), call('tu-b')]),
      toolResult('tu-a', 'a'),
      toolResult('tu-b', 'b'),
    ];
    expect(ensureToolResultPairing(messages)).toEqual(messages);
  });
});

// ===========================================================================
// convertMessages — user messages
// convertMessages — ユーザーメッセージの変換
// ===========================================================================

// 【補足】期待値で使うキャッシュ指定。`as const` で type をリテラル型 'ephemeral' に固定している。
const CACHE = { type: 'ephemeral' } as const;

// 【補足】convertMessages の出力では、最後のメッセージの最後のキャッシュ可能ブロック（text / image）に
// cacheControl が付く（packages/harness/core/src/prompts/cache-control.ts の addCacheBreakpoints）。
// ここが「前回までのリクエストと共通の部分」の終わりを示し、プロバイダーはそこまでをキャッシュする。
describe('convertMessages — user messages', () => {
  // 【補足】文字列本文のユーザーメッセージはそのまま（文字列本文にはブレークポイントを付けない）。
  it('保留标准字符串用户内容', () => {
    const result = convertMessages([{ role: 'user', content: 'hello' }]);
    expect(result).toEqual([{ role: 'user', content: 'hello' }]);
  });

  // テキストブロックは結合せず別々のまま残し、最後のブロックにだけキャッシュブレークポイントを付ける。
  it('keeps text blocks separate and marks the last one as cache breakpoint', () => {
    const result = convertMessages([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'first' },
          { type: 'text', text: 'second' },
        ],
      },
    ]);
    expect(result).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'first' },
          { type: 'text', text: 'second', cacheControl: CACHE },
        ],
      },
    ]);
  });

  // base64 の画像ブロックをインライン画像ソースとして出力する（画像もキャッシュ対象）。
  it('converts base64 image blocks to inline image sources', () => {
    const result = convertMessages([
      {
        role: 'user',
        content: [
          {
            type: 'image',
            source: {
              type: 'base64',
              mediaType: 'image/png',
              data: 'iVBOR...',
            },
          },
        ],
      },
    ]);
    expect(result[0].content).toEqual([
      {
        type: 'image',
        source: { type: 'base64', mediaType: 'image/png', data: 'iVBOR...' },
        cacheControl: CACHE,
      },
    ]);
  });

  // プロバイダー向けの経路では、非対応の SVG データを送らず説明テキストに置き換える。
  // 【補足】非対応形式を送るとリクエスト全体が拒否されるため、対応形式（PNG/JPEG/GIF/WebP）を明示した文に替える。
  it('does not emit unsupported SVG data on the provider path', () => {
    const result = convertMessages([
      {
        role: 'user',
        content: [
          {
            type: 'image',
            source: {
              type: 'base64',
              mediaType: 'image/svg+xml',
              data: 'PHN2Zz48L3N2Zz4=',
            },
          },
        ],
      },
    ]);

    expect(result[0].content).toEqual([
      {
        type: 'text',
        text: '[Unsupported image omitted: image/svg+xml. Supported formats are PNG, JPEG, GIF, and WebP.]',
        cacheControl: CACHE,
      },
    ]);
  });

  // URL 形式の画像ブロックを変換する。
  it('converts URL image blocks', () => {
    const result = convertMessages([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          {
            type: 'image',
            source: { type: 'url', url: 'https://example.com/img.png' },
          },
        ],
      },
    ]);
    expect(result[0].content).toEqual([
      { type: 'text', text: 'look' },
      {
        type: 'image',
        source: { type: 'url', url: 'https://example.com/img.png' },
        cacheControl: CACHE,
      },
    ]);
  });

  // 【補足】data URL 形式の画像ソースは変換せずそのまま残す。プロバイダー固有の形式への変換は
  // Transport 層（実際に HTTP リクエストを組み立てる層）の責務。最後のブロックがテキストなのでそちらに印が付く。
  it('保留标准 data URL 图片源供 Transport 映射', () => {
    const result = convertMessages([
      {
        role: 'user',
        content: [
          {
            type: 'image',
            source: { type: 'url', url: 'data:image/png;base64,abc' },
          },
          { type: 'text', text: 'see above' },
        ],
      },
    ]);
    expect(result[0].content).toEqual([
      {
        type: 'image',
        source: { type: 'url', url: 'data:image/png;base64,abc' },
      },
      { type: 'text', text: 'see above', cacheControl: CACHE },
    ]);
  });

  // 【補足】ツール結果は後続のユーザー本文より前という順序を保ち、isError も保持する。
  it('保留标准工具结果在用户正文之前的顺序', () => {
    const result = convertMessages([
      assistantCalls([call('tu-1', READ_FILE_TOOL_NAME)]),
      {
        role: 'tool',
        toolCallId: 'tu-1',
        content: [{ type: 'text', text: 'result text' }],
        isError: true,
      },
      { role: 'user', content: [{ type: 'text', text: 'please continue' }] },
    ]);
    expect(result.slice(1)).toEqual([
      {
        role: 'tool',
        toolCallId: 'tu-1',
        content: [{ type: 'text', text: 'result text' }],
        isError: true,
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'please continue', cacheControl: CACHE },
        ],
      },
    ]);
  });

  // 【補足】ツール結果内のテキストブロックの順序を保つ。最後のメッセージがツール結果の場合、
  // キャッシュの印はメッセージ自体（role: 'tool' の cacheControl）に付き、個々のブロックには付かない。
  it('保留标准工具结果的文本块顺序及缓存断点', () => {
    const result = convertMessages([
      assistantCalls([call('tu-2', READ_FILE_TOOL_NAME)]),
      toolResult('tu-2', [
        { type: 'text', text: 'part1' },
        { type: 'text', text: 'part2' },
      ]),
    ]);
    expect(byRole(result, 'tool')[0].content).toEqual([
      { type: 'text', text: 'part1' },
      { type: 'text', text: 'part2' },
    ]);
  });

  // 【補足】すでに整形済みのユーザーメッセージ（本文が空配列）を作り直さず、そのまま返す。
  it('不重新投影已准备好的用户消息', () => {
    const message: ModelStreamMessage = { role: 'user', content: [] };
    expect(convertMessages([message])).toEqual([message]);
  });

  // 【補足】先頭の孤立ツール結果を削除しても、代わりに架空のユーザーメッセージを作らない。
  it('删除头部孤立工具结果时不创建虚构用户消息', () => {
    expect(convertMessages([toolResult('tu-ghost', 'orphan')])).toEqual([]);
  });

  // 【補足】テキストだけの assistant の後に続く孤立ツール結果を削除しても、assistant 自体は残す。
  it('删除正文响应后的孤立工具结果时保留 assistant', () => {
    expect(
      convertMessages([
        { role: 'assistant', content: 'done' },
        toolResult('tu-stale', 'stale'),
      ]),
    ).toEqual([{ role: 'assistant', content: 'done' }]);
  });

  // 【補足】呼び出し側が明示した cacheControl（TTL '1h' 付き）を上書き・削除しない。
  it('保留标准文本块的 cacheControl 和 TTL', () => {
    const result = convertMessages(
      [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'cached',
              cacheControl: { type: 'ephemeral', ttl: '1h' },
            },
          ],
        },
        { role: 'assistant', content: 'ok' },
      ],
      false,
    );
    expect(result[0].content).toEqual([
      {
        type: 'text',
        text: 'cached',
        cacheControl: { type: 'ephemeral', ttl: '1h' },
      },
    ]);
  });
});

// ===========================================================================
// convertMessages — assistant messages
// convertMessages — assistant メッセージの変換
// ===========================================================================

describe('convertMessages — assistant messages', () => {
  // 【補足】文字列本文の assistant はそのまま。
  it('保留标准字符串 assistant 内容', () => {
    expect(convertMessages([{ role: 'assistant', content: 'hello' }])).toEqual([
      { role: 'assistant', content: 'hello' },
    ]);
  });

  // 【補足】toolCalls（ツール呼び出し）と JSON 文字列の引数をそのまま保つ。
  it('保留标准 toolCalls 与 JSON 参数', () => {
    const result = convertMessages([
      assistantCalls([
        call(
          'tu-abc',
          READ_FILE_TOOL_NAME,
          JSON.stringify({ path: '/test.ts' }),
        ),
      ]),
    ]);
    expect(result[0]).toEqual({
      role: 'assistant',
      content: [],
      toolCalls: [
        {
          id: 'tu-abc',
          name: READ_FILE_TOOL_NAME,
          arguments: JSON.stringify({ path: '/test.ts' }),
        },
      ],
    });
  });

  // thinking（思考）・redacted_thinking（暗号化された思考）・text を元の順序のまま保つ。
  // 【補足】プロバイダーによっては、前ターンの思考ブロックを署名（signature）ごと元の形で送り返すことを
  // 要求するため、順序や内容を変えてはいけない。キャッシュの印は最後の text に付く。
  it('keeps thinking, redacted_thinking and text in their original order', () => {
    const result = convertMessages([
      {
        role: 'assistant',
        content: [
          {
            type: 'thinking',
            thinking: 'Let me think...',
            signature: 'sig-123',
          },
          { type: 'redacted_thinking', data: 'encrypted-blob' },
          { type: 'text', text: 'Here is my answer' },
        ],
      },
    ]);
    expect(result[0].content).toEqual([
      { type: 'thinking', thinking: 'Let me think...', signature: 'sig-123' },
      { type: 'redacted_thinking', data: 'encrypted-blob' },
      { type: 'text', text: 'Here is my answer', cacheControl: CACHE },
    ]);
  });

  // 【補足】署名が空文字列の思考ブロックがあっても、内部形式向けの変換（投影）は起きずそのまま残る。
  it('标准消息中的空签名不会触发内部格式投影', () => {
    const result = convertMessages([
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hmm', signature: '' },
          { type: 'text', text: 'answer' },
        ],
      },
    ]);
    expect(result[0].content).toEqual([
      { type: 'thinking', thinking: 'hmm', signature: '' },
      { type: 'text', text: 'answer', cacheControl: CACHE },
    ]);
  });

  // thinking ブロックに付いたプロバイダー固有の推論（reasoning）メタデータをそのまま運ぶ。
  // 【補足】例: OpenAI Responses API の reasoning アイテム。次のリクエストで同じプロバイダーに返すために必要。
  it('carries provider reasoning metadata on the thinking block', () => {
    const reasoningItem = {
      id: 'rs-summary-only',
      type: 'reasoning',
      summary: [{ type: 'summary_text', text: 'Provider summary' }],
    };
    const result = convertMessages([
      {
        role: 'assistant',
        content: [
          {
            type: 'thinking',
            thinking: 'Provider summary',
            reasoning: reasoningItem,
          },
          { type: 'text', text: 'answer' },
        ],
      },
    ]);

    expect(result[0].content).toContainEqual({
      type: 'thinking',
      thinking: 'Provider summary',
      reasoning: reasoningItem,
    });
  });

  // reasoning メタデータは、同じ redacted_thinking ブロックの暗号文と対のまま保つ。
  // 【補足】複数ブロックがあっても、メタデータが別のブロックへ移ったりしないこと。
  it('keeps reasoning metadata paired with ciphertext of the same redacted block', () => {
    const result = convertMessages([
      {
        role: 'assistant',
        content: [
          {
            type: 'redacted_thinking',
            data: 'encrypted-a',
            reasoning: { id: 'id-a' },
          },
          { type: 'redacted_thinking', data: 'encrypted-b' },
          { type: 'text', text: 'answer' },
        ],
      },
    ]);

    expect(result[0].content).toEqual([
      {
        type: 'redacted_thinking',
        data: 'encrypted-a',
        reasoning: { id: 'id-a' },
      },
      { type: 'redacted_thinking', data: 'encrypted-b' },
      { type: 'text', text: 'answer', cacheControl: CACHE },
    ]);
  });

  // 【補足】ツール呼び出しの引数 JSON テキストを再整形せずそのまま残す（バイト単位の一致がキャッシュに効く）。
  it('原样保留工具调用的 JSON 文本', () => {
    const result = convertMessages([
      assistantCalls([call('tu-1', 'shell', '{"command":"ls"}')]),
    ]);
    expect(byRole(result, 'assistant')[0].toolCalls).toEqual([
      { id: 'tu-1', name: 'shell', arguments: '{"command":"ls"}' },
    ]);
  });

  // 【補足】複数のツール呼び出しの順序と本文テキストを保つ。第 2 引数 true は skipCacheWrite
  // （最後から 2 番目のメッセージに印を付けるモード）。
  it('保留多个标准工具调用的顺序和正文', () => {
    const result = convertMessages(
      [
        assistantCalls(
          [call('tu-1', 'read'), call('tu-2', 'write'), call('tu-3', 'shell')],
          [{ type: 'text', text: 'between' }],
        ),
        toolResult('tu-1', 'read result'),
        toolResult('tu-2', 'write result'),
        toolResult('tu-3', 'shell result'),
      ],
      true,
    );
    const [assistant] = byRole(result, 'assistant');
    expect(assistant.toolCalls?.map((call) => call.id)).toEqual([
      'tu-1',
      'tu-2',
      'tu-3',
    ]);
    expect(assistant.content).toEqual([{ type: 'text', text: 'between' }]);
  });

  // 【補足】ツール名（ハイフンやバージョン表記を含む名前でも）を書き換えない。
  it('不重新改写标准工具调用的名称', () => {
    const result = convertMessages([
      assistantCalls([call('tu-1', 'my-tool_v2')]),
    ]);
    expect(byRole(result, 'assistant')[0].toolCalls?.[0].name).toBe(
      'my-tool_v2',
    );
  });
});

// ===========================================================================
// convertMessages — full conversation flow
// convertMessages — 会話全体の流れ
// ===========================================================================

describe('convertMessages — full conversation flow', () => {
  // 【補足】user → assistant（ツール呼び出し）→ tool → user という複数ターンの順序をそのまま保つ。
  it('保留标准用户、assistant、工具结果与后续输入的多轮顺序', () => {
    const result = convertMessages([
      { role: 'user', content: 'Read test.ts' },
      assistantCalls(
        [call('tu-1', READ_FILE_TOOL_NAME, '{"path":"test.ts"}')],
        [{ type: 'text', text: 'I will read that file.' }],
      ),
      toolResult('tu-1', 'file contents here'),
      { role: 'user', content: [{ type: 'text', text: 'What does it do?' }] },
    ]);

    expect(result.map((msg) => msg.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'user',
    ]);
    expect(byRole(result, 'assistant')[0].toolCalls).toHaveLength(1);
    expect(byRole(result, 'tool')[0].toolCallId).toBe('tu-1');
  });

  // 会話全体の中で、結果の無い孤立した tool_use を修復する。
  it('handles orphan tool_use repair in full conversation', () => {
    const result = convertMessages([
      assistantCalls([call('tu-orphan', 'shell')]),
      { role: 'user', content: 'what happened?' },
    ]);

    // assistant + tool (synthetic) + user
    // assistant + tool（合成された結果）+ user の順になる
    expect(result.map((msg) => msg.role)).toEqual([
      'assistant',
      'tool',
      'user',
    ]);
    expect(byRole(result, 'tool')[0]).toMatchObject({
      toolCallId: 'tu-orphan',
      isError: true,
    });
  });

  // 【補足】system メッセージはそのまま残す。未知のロール向けの互換処理は入れない。
  it('保留标准 system 消息，不引入未知角色兼容', () => {
    const messages: ModelStreamMessage[] = [
      { role: 'system', content: 'rules' },
      { role: 'user', content: 'hello' },
    ];
    expect(convertMessages(messages)).toEqual(messages);
  });
});

// ===========================================================================
// convertMessages — tool_result multimodal content
// convertMessages — tool_result のマルチモーダル（画像を含む）コンテンツ
// ===========================================================================

// 【補足】screenshot ツールの呼び出しと、その結果（content）の組を作るヘルパー。
function toolResultHistory(
  id: string,
  content: ModelStreamToolResultContent,
): ModelStreamMessage[] {
  return [assistantCalls([call(id, 'screenshot')]), toolResult(id, content)];
}

// 【補足】ツール結果に含まれる画像（スクリーンショットや画像ファイルの読み取り結果）の扱いを検証する。
// ツール結果が最後のメッセージなので、どのテストでも cacheControl は tool メッセージ自体に付く。
describe('convertMessages — tool_result multimodal content', () => {
  // base64 の画像ブロックを role=tool のメッセージ上に残す。
  it('keeps base64 image blocks on the role=tool message', () => {
    const result = convertMessages(
      toolResultHistory('tu-img', [
        {
          type: 'image',
          source: { type: 'base64', mediaType: 'image/png', data: 'abc123' },
        },
      ]),
    );
    expect(byRole(result, 'tool')[0].content).toEqual([
      {
        type: 'image',
        source: { type: 'base64', mediaType: 'image/png', data: 'abc123' },
      },
    ]);
    expect(byRole(result, 'tool')[0]).toHaveProperty('cacheControl', CACHE);
  });

  // URL 形式の画像ブロックを role=tool のメッセージ上に残す。
  it('keeps URL image blocks on the role=tool message', () => {
    const result = convertMessages(
      toolResultHistory('tu-img2', [
        {
          type: 'image',
          source: { type: 'url', url: 'https://example.com/screenshot.png' },
        },
      ]),
    );
    expect(byRole(result, 'tool')[0].content).toEqual([
      {
        type: 'image',
        source: { type: 'url', url: 'https://example.com/screenshot.png' },
      },
    ]);
    expect(byRole(result, 'tool')[0]).toHaveProperty('cacheControl', CACHE);
  });

  // テキストと画像が混在する tool_result のブロック順序を保つ。
  it('preserves mixed text and image blocks in tool_result order', () => {
    const result = convertMessages(
      toolResultHistory('tu-mixed', [
        { type: 'text', text: 'Screenshot: ' },
        {
          type: 'image',
          source: {
            type: 'base64',
            mediaType: 'image/jpeg',
            data: 'jpegdata',
          },
        },
      ]),
    );
    expect(byRole(result, 'tool')[0].content).toEqual([
      { type: 'text', text: 'Screenshot: ' },
      {
        type: 'image',
        source: { type: 'base64', mediaType: 'image/jpeg', data: 'jpegdata' },
      },
    ]);
    expect(byRole(result, 'tool')[0]).toHaveProperty('cacheControl', CACHE);
  });

  // 【補足】画像入力に対応しないモデル（supportsVision: false）向けの変換。
  // セッション途中で /model によりモデルを切り替えると、履歴に残った画像が非対応モデルへ送られ、
  // プロバイダーがリクエスト全体を拒否してセッションが進まなくなる。それを防ぐため、画像を
  // NON_VISION_IMAGE_PLACEHOLDER（画像を省略した旨とモデル切り替えを促す説明文）に置き換える。
  describe('supportsVision: false', () => {
    const userImageHistory: ModelStreamMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look at this' },
          {
            type: 'image',
            source: {
              type: 'base64',
              mediaType: 'image/png',
              data: 'abc',
            },
          },
        ],
      },
    ];

    // ユーザーの画像ブロックをテキストのプレースホルダーに格下げする。
    it('downgrades user image blocks to a text placeholder', () => {
      const result = convertMessages(userImageHistory, false, {
        supportsVision: false,
      });

      expect(result).toEqual([
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look at this' },
            {
              type: 'text',
              text: NON_VISION_IMAGE_PLACEHOLDER,
              cacheControl: CACHE,
            },
          ],
        },
      ]);
    });

    // モデルが画像に対応していれば画像ブロックを残す。
    it('keeps image blocks when the model supports vision', () => {
      const result = convertMessages(userImageHistory, false, {
        supportsVision: true,
      });

      expect(result[0].content).toEqual([
        { type: 'text', text: 'look at this' },
        {
          type: 'image',
          source: { type: 'base64', mediaType: 'image/png', data: 'abc' },
          cacheControl: CACHE,
        },
      ]);
    });

    // オプション未指定なら既定で画像をそのまま通す。
    // 【補足】既存の呼び出し元の挙動を変えないよう、supportsVision の既定値は true になっている。
    it('defaults to passing images through when no option is given', () => {
      const result = convertMessages(userImageHistory);

      expect(result[0].content).toContainEqual(
        expect.objectContaining({ type: 'image' }),
      );
    });

    // 画像だけのユーザーターンも削除せず、テキストだけのメッセージとして残す。
    // 【補足】ターンごと消すと user / assistant の交互の並びが崩れ、プロバイダーに拒否されうるため。
    it('keeps an image-only user turn alive as a text-only message', () => {
      const result = convertMessages(
        [
          {
            role: 'user',
            content: [
              {
                type: 'image',
                source: { type: 'url', url: 'https://example.com/img.png' },
              },
            ],
          },
        ],
        false,
        { supportsVision: false },
      );

      expect(result).toEqual([
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: NON_VISION_IMAGE_PLACEHOLDER,
              cacheControl: CACHE,
            },
          ],
        },
      ]);
    });

    // tool_result の画像を 1 つのテキストブロックにまとめる。
    it('collapses tool_result image content into a text block', () => {
      const result = convertMessages(
        toolResultHistory('tu-novl', [
          {
            type: 'image',
            source: { type: 'base64', mediaType: 'image/png', data: 'abc123' },
          },
        ]),
        false,
        { supportsVision: false },
      );

      expect(byRole(result, 'tool')[0]).toEqual({
        role: 'tool',
        toolCallId: 'tu-novl',
        cacheControl: CACHE,
        content: [
          {
            type: 'text',
            text: NON_VISION_IMAGE_PLACEHOLDER,
          },
        ],
      });
    });

    // 変換後の履歴のどこにも画像ブロック（"image" や base64 データ）が残らないこと。
    it('emits no image block anywhere in the converted history', () => {
      const result = convertMessages(
        [
          ...userImageHistory,
          { role: 'assistant', content: 'noted' },
          {
            role: 'user',
            content: [
              {
                type: 'image',
                source: {
                  type: 'base64',
                  mediaType: 'image/jpeg',
                  data: 'jpegdata',
                },
              },
              { type: 'text', text: 'continue' },
            ],
          },
        ],
        false,
        { supportsVision: false },
      );

      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain('"image"');
      expect(serialized).not.toContain('base64');
    });
  });

  // 【補足】画像をテキストに置き換えても、末尾ではないブロックが持っていたキャッシュ TTL（'1h'）を引き継ぐ。
  // 通常の PNG（非対応モデルのため置換）と SVG（形式自体が非対応のため置換）の両方で確認し、
  // 凍結した入力が変更されないことも見る。
  it.each(['image/png', 'image/svg+xml'])(
    '图片降级保留非末尾块的缓存 TTL（%s）',
    (mediaType) => {
      const image: ModelStreamMessage = {
        role: 'user',
        content: Object.freeze([
          Object.freeze({
            type: 'image',
            source: Object.freeze({ type: 'base64', mediaType, data: 'abc' }),
            cacheControl: Object.freeze({ type: 'ephemeral', ttl: '1h' }),
          }),
        ]),
      };
      const history = Object.freeze([
        image,
        { role: 'assistant' as const, content: 'noted' },
      ]);
      const saved = structuredClone(history);
      const result = convertMessages(history, false, { supportsVision: false });
      expect(blocks(result[0])[0]).toMatchObject({
        type: 'text',
        cacheControl: { type: 'ephemeral', ttl: '1h' },
      });
      expect(history).toEqual(saved);
    },
  );

  // 【補足】空のツール結果（content: []）はそのまま残す。本文欠落や不正な画像に対する互換処理は入れない。
  it('保留标准空工具结果，不使用缺失正文或非法图片兼容', () => {
    const result = convertMessages(toolResultHistory('tu-empty', []));
    expect(byRole(result, 'tool')[0]).toEqual({
      ...toolResult('tu-empty', []),
      cacheControl: CACHE,
    });
  });
});

// ===========================================================================
// normalizeMessagesForAPI — integration tests with Message[] input
// normalizeMessagesForAPI — Message[] を入力とする結合テスト
// ===========================================================================

// Helpers for constructing Message objects
// Message オブジェクトを組み立てるヘルパー
// 【補足】makeUserMsg / makeAssistantMsg / makeAttachmentMsg は、保存される履歴（transcript）側の形式
// （Anthropic Messages API に近い snake_case の構造。例: tool_use_id、cache_control）でメッセージを作る。
// uuid はランダム、timestamp は現在時刻。makeAssistantMsg の overrides で message.id やモデル情報などを
// 上書きできる（Partial<T> は T の全プロパティを省略可能にした型）。
function makeUserMsg(content: UserMessage['message']['content']): UserMessage {
  return {
    type: 'user',
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    message: {
      role: 'user',
      content,
    },
  };
}

function makeAssistantMsg(
  content: AssistantMessage['message']['content'],
  overrides?: Partial<AssistantMessage['message']>,
): AssistantMessage {
  return {
    type: 'assistant',
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    message: {
      type: 'message',
      role: 'assistant',
      stop_sequence: null,
      container: null,
      context_management: null,
      id: randomUUID(),

      model: 'test',
      stop_reason: 'end_turn',

      usage: {
        ...cloneUsage(),
        input_tokens: 10,
        output_tokens: 5,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      content,

      ...overrides,
    },
  };
}

function makeAttachmentMsg(
  attachment: AttachmentMessage['attachment'],
): AttachmentMessage {
  return {
    type: 'attachment',
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    attachment,
  };
}

// 【補足】1 リクエストに含める画像数の上限（既定 50。getMaxRequestImages で環境変数から変更可能）を
// 超えたとき、古い画像から削る処理（limitImagesForAPI）を検証する。仕組み:
// 1. 履歴の先頭から画像を数え、上限（50）を超えた時点で、上限の 40% 分の余裕（headroom）を残した
//    30 枚まで一気に減らす。
// 2. その後また増えて 50 を超えたら、再び 30 枚に減らす（例: 51 枚 → 30、52 → 31、71 → 50、72 → 30）。
// 3. 削るのは古い（先頭側の）画像から。tool 結果内の画像はプレースホルダー
//    '[media removed: request limit]' に置き換わり、ユーザーターンが空になる場合もプレースホルダーを残す。
// 【推測】1 枚ずつ削ると毎ターン先頭部分が変わってプロンプトキャッシュが効かなくなるため、
// まとめて削り、次に削るまでの間はリクエストの先頭を安定させている。
describe('convertMessages — request image limit', () => {
  // 【補足】image(i) は URL 画像ブロック 1 つ、images(count, start) は連番の画像配列を作る。
  // imageUrls は変換結果に残った画像を履歴順に URL（base64 なら data URL）で列挙する。
  const placeholder = '[media removed: request limit]';
  const image = (index: number) => ({
    type: 'image' as const,
    source: {
      type: 'url' as const,
      url: `https://example.test/page-${index}.png`,
    },
  });
  const images = (count: number, start = 0) =>
    Array.from({ length: count }, (_, index) => image(start + index));
  const imageUrls = (messages: readonly ModelStreamMessage[]) =>
    messages.flatMap((message) =>
      Array.isArray(message.content)
        ? message.content.flatMap((part) =>
            part.type === 'image'
              ? [
                  part.source.type === 'url'
                    ? part.source.url
                    : `data:${part.source.mediaType};base64,${part.source.data}`,
                ]
              : [],
          )
        : [],
    );

  // 【補足】[入力枚数, 残る枚数] の表。50 枚以下は削除なし、51 枚で 30 枚に、以降は上の規則どおり。
  // 残るのは常に最新（末尾側）の画像であることと、テキストが消えないことを確認する。
  it.each([
    [0, 0],
    [1, 1],
    [49, 49],
    [50, 50],
    [51, 30],
    [52, 31],
    [71, 50],
    [72, 30],
    [101, 38],
  ])(
    'retains the newest images for %i input images (%i retained)',
    (count, retained) => {
      const content: UserMessage['message']['content'] = [
        { type: 'text', text: 'Inspect these pages' },
        ...images(count),
      ];
      const result = convertMessages(
        normalizeMessagesForAPI([makeUserMsg(content)]),
      );
      expect(imageUrls(result)).toEqual(
        images(retained, count - retained).map((block) =>
          block.source.type === 'url' ? block.source.url : '',
        ),
      );
      expect(JSON.stringify(result)).toContain('Inspect these pages');
    },
  );

  // 【補足】上限を設定した場合の表 [上限, 入力枚数, 残る枚数]。削減後の枚数は 上限 - floor(上限 × 0.4)。
  // 上限 100 なら 60、上限 3 なら 2、上限 1 なら floor(0.4) = 0 で余裕なしの 1。
  it.each([
    [100, 100, 100],
    [100, 101, 60],
    [100, 141, 100],
    [100, 142, 60],
    [3, 4, 2],
    [1, 2, 1],
  ])(
    'uses configured limit %i for %i images (%i retained)',
    (maxRequestImages, count, retained) => {
      const input: ModelStreamMessage[] = [
        { role: 'user', content: images(count) },
      ];
      expect(
        imageUrls(convertMessages(input, false, { maxRequestImages })),
      ).toEqual(
        images(retained, count - retained).map((block) => block.source.url),
      );
    },
  );

  // 【補足】画像削除の診断ログの検証。runLogger.log をスパイし、mockImplementation で実際の出力は抑える。
  // afterEach の vi.restoreAllMocks() で各テスト後にスパイを元に戻す。
  describe('image trimming diagnostics', () => {
    afterEach(() => vi.restoreAllMocks());

    // 【補足】削除が起きたら、画像ごとではなく集計値（元の枚数・削除数・残数）で 1 回だけログを出す。
    it.each([
      [51, 21, 30],
      [52, 21, 31],
      [72, 42, 30],
      [101, 63, 38],
    ])('logs totals once for %i images', (original, removed, retained) => {
      const log = vi.spyOn(runLogger, 'log').mockImplementation(() => {});
      convertMessages(normalizeMessagesForAPI([makeUserMsg(images(original))]));
      expect(log).toHaveBeenCalledExactlyOnceWith(
        '[RequestConverter] Trimmed request history images',
        { original, removed, retained },
      );
    });

    // 【補足】削除が不要な枚数（0・49・50）ではログを出さない。
    it.each([0, 49, 50])(
      'does not log when %i images need no trimming',
      (count) => {
        const log = vi.spyOn(runLogger, 'log').mockImplementation(() => {});
        convertMessages(
          normalizeMessagesForAPI([
            makeUserMsg([{ type: 'text', text: 'Inspect' }, ...images(count)]),
          ]),
        );
        expect(log).not.toHaveBeenCalled();
      },
    );

    // 非画像対応モデルでは画像がすべてプレースホルダーになるため、削除のログは出ない。
    it('does not log trimming for a non-vision model', () => {
      const log = vi.spyOn(runLogger, 'log').mockImplementation(() => {});
      convertMessages(
        normalizeMessagesForAPI([makeUserMsg(images(51))]),
        false,
        {
          supportsVision: false,
        },
      );
      expect(log).not.toHaveBeenCalled();
    });
  });

  // PDF のページ読み取りが続いても、ツールの対応・テキスト・元の履歴を保つ。
  // 【補足】PDF を 1 ページずつ 52 回読んだ（各結果に画像 1 枚）履歴で、古い 21 枚だけがプレースホルダーに
  // 置き換わり、呼び出しと結果の対応・テキスト（Turn n / Page n）はすべて残ること。入力の履歴と
  // normalize の結果が変更されないこと、同じ入力から毎回同じ結果になる（決定的）ことも確認する。
  it('preserves tool pairs, text and original history across PDF page reads', () => {
    const history: Message[] = Array.from({ length: 52 }, (_, index) => [
      makeAssistantMsg([
        {
          type: 'tool_use',
          id: `read-${index}`,
          name: READ_FILE_TOOL_NAME,
          input: { pages: `${index + 1}` },
        },
      ]),
      makeUserMsg([
        { type: 'text', text: `Turn ${index}` },
        {
          type: 'tool_result',
          tool_use_id: `read-${index}`,
          content: [{ type: 'text', text: `Page ${index + 1}` }, image(index)],
        },
      ]),
    ]).flat();
    const original = structuredClone(history);
    const normalized = normalizeMessagesForAPI(history);
    const originalProjection = structuredClone(normalized);
    const result = convertMessages(normalized);

    expect(imageUrls(result)).toEqual(
      images(31, 21).map((block) =>
        block.source.type === 'url' ? block.source.url : '',
      ),
    );
    const tools = byRole(result, 'tool');
    expect(tools).toHaveLength(52);
    for (let index = 0; index < 52; index++) {
      expect(tools[index].toolCallId).toBe(`read-${index}`);
      expect(JSON.stringify(tools[index].content)).toContain(
        `Page ${index + 1}`,
      );
      expect(JSON.stringify(result)).toContain(`Turn ${index}`);
      expect(byRole(result, 'assistant')[index].toolCalls?.[0].id).toBe(
        `read-${index}`,
      );
      if (index < 21)
        expect(JSON.stringify(tools[index].content)).toContain(placeholder);
    }
    expect(normalized).toEqual(originalProjection);
    expect(history).toEqual(original);
    expect(convertMessages(normalizeMessagesForAPI(history))).toEqual(result);
  });

  // メッセージ直下の base64 画像と、ツール結果内の URL 画像を履歴順に合算して数える。
  // 【補足】base64 20 枚 + URL 32 枚 = 52 枚 → 31 枚残る。base64 20 枚と最初の URL 1 枚が削られ、
  // ユーザーのテキストは残り、ツール結果の先頭画像はプレースホルダーになる。
  it('counts top-level base64 and nested URL images together in history order', () => {
    const base64Images: ImageBlockParam[] = images(20).map((_, index) => ({
      type: 'image',
      source: {
        type: 'base64',
        media_type: 'image/png',
        data: Buffer.from(`image-${index}`).toString('base64'),
      },
    }));
    const result = convertMessages(
      normalizeMessagesForAPI([
        makeUserMsg([
          { type: 'text', text: 'Keep this text' },
          ...base64Images,
        ]),
        makeAssistantMsg([
          {
            type: 'tool_use',
            id: 'read',
            name: READ_FILE_TOOL_NAME,
            input: {},
          },
        ]),
        makeUserMsg([
          { type: 'tool_result', tool_use_id: 'read', content: images(32, 20) },
        ]),
      ]),
    );
    expect(imageUrls(result)).toEqual(
      images(31, 21).map((block) =>
        block.source.type === 'url' ? block.source.url : '',
      ),
    );
    expect(textAt(byRole(result, 'user')[0])).toBe('Keep this text');
    expect(blocks(byRole(result, 'tool')[0])[0]).toEqual({
      type: 'text',
      text: placeholder,
    });
  });

  // 画像だけのユーザーターンの画像がすべて削られても、空にせずプレースホルダーを残す。
  it('keeps a placeholder when an entire image-only user turn is removed', () => {
    const result = convertMessages(
      normalizeMessagesForAPI([
        makeUserMsg(images(21)),
        makeAssistantMsg([{ type: 'text', text: 'Continue', citations: null }]),
        makeUserMsg(images(30, 21)),
      ]),
    );
    expect(textAt(result[0])).toBe(placeholder);
    expect(imageUrls(result)).toHaveLength(30);
  });

  // 標準形式の入力で、ロール・ツールのメタデータ・推論ブロック・残す画像のソースを変えない。
  // 【補足】合計 52 枚のうち、先頭ユーザーの 20 枚とツール結果の最初の 1 枚が削られる。
  // assistant の署名付き thinking や reasoning メタデータは完全に一致したまま（toEqual）。
  // skipCacheWrite=true なので、最後のユーザーメッセージには印が付かず入力と同一になる。
  it('preserves standard role, tool metadata, reasoning and retained image sources', () => {
    const retainedImages = Array.from({ length: 32 }, (_, index) => ({
      type: 'image' as const,
      source:
        index % 2 === 0
          ? {
              type: 'base64' as const,
              mediaType: 'image/png',
              data: Buffer.from(`tool-${index}`).toString('base64'),
            }
          : {
              type: 'url' as const,
              url: `https://example.test/tool-${index}.png`,
            },
    }));
    const assistant: ModelStreamAssistantMessage = {
      role: 'assistant',
      content: [
        {
          type: 'thinking',
          thinking: 'reasoning',
          signature: 'original-signature',
        },
        {
          type: 'redacted_thinking',
          data: 'opaque-data',
          reasoning: { id: 'reasoning-id' },
        },
      ],
      toolCalls: [call('read', READ_FILE_TOOL_NAME, '{"pages":"1-32"}')],
    };
    const input: ModelStreamMessage[] = [
      { role: 'user', content: images(20) },
      assistant,
      {
        role: 'tool',
        toolCallId: 'read',
        isError: false,
        content: [{ type: 'text', text: 'pages' }, ...retainedImages],
      },
      { role: 'user', content: 'Keep going' },
    ];
    const before = structuredClone(input);
    const result = convertMessages(input, true);
    expect(result.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'user',
    ]);
    expect(textAt(result[0])).toBe(placeholder);
    expect(result[1]).toEqual(assistant);
    expect(result[2]).toMatchObject({
      role: 'tool',
      toolCallId: 'read',
      isError: false,
    });
    expect(blocks(result[2])).toEqual([
      { type: 'text', text: 'pages' },
      { type: 'text', text: placeholder },
      ...retainedImages.slice(1, -1),
      retainedImages.at(-1),
    ]);
    expect(result[3]).toEqual(input[3]);
    expect(input).toEqual(before);
  });

  // 別々に正規化した前半（49 枚）と後半（3 枚）を連結しても、合計（52 枚）に対して上限を適用する。
  // 【補足】fork（分岐エージェント）は別々に正規化した履歴を連結して送るため、最終結果で制限する必要がある。
  it('limits combined pre-projected history and newly normalized suffixes', () => {
    const prefix = normalizeMessagesForAPI([makeUserMsg(images(49))]);
    const suffix = normalizeMessagesForAPI([makeUserMsg(images(3, 49))]);
    expect(imageUrls(convertMessages([...prefix, ...suffix]))).toEqual(
      images(31, 21).map((block) =>
        block.source.type === 'url' ? block.source.url : '',
      ),
    );
  });

  // 添付（attachment: image_file）から展開された画像も数に含める（51 枚 → 30 枚）。元の添付は変更しない。
  // 【補足】`as unknown as X` は型を強制的に変換する二段キャスト。テスト用に最小限のフィールドで添付を作るため。
  it('counts expanded image attachments without modifying them', () => {
    const history = [
      makeUserMsg('Inspect the attachments'),
      ...images(51).map((_, index) =>
        makeAttachmentMsg({
          type: 'image_file',
          filename: `/tmp/page-${index}.png`,
          displayPath: `/tmp/page-${index}.png`,
          mediaType: 'image/png',
          base64: Buffer.from(`page-${index}`).toString('base64'),
        } as unknown as AttachmentMessage['attachment']),
      ),
    ];
    const original = structuredClone(history);
    expect(
      imageUrls(convertMessages(normalizeMessagesForAPI(history))),
    ).toHaveLength(30);
    expect(history).toEqual(original);
  });

  // 正規化の段階で除去される画像は数えない。
  // 【補足】エラーになったツール結果（is_error）内の画像と、非対応の SVG は除去される。
  // 残る 50 枚はちょうど上限なので、削除もプレースホルダーも発生しない。
  it('does not count images stripped during normalization', () => {
    const result = convertMessages(
      normalizeMessagesForAPI([
        makeAssistantMsg([
          {
            type: 'tool_use',
            id: 'failed',
            name: READ_FILE_TOOL_NAME,
            input: {},
          },
        ]),
        makeUserMsg([
          {
            type: 'tool_result',
            tool_use_id: 'failed',
            is_error: true,
            content: [image(100)],
          },
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: 'image/svg+xml',
              data: 'PHN2Zy8+',
            },
          },
          ...images(50),
        ]),
      ]),
    );
    expect(imageUrls(result)).toEqual(
      images(50).map((block) =>
        block.source.type === 'url' ? block.source.url : '',
      ),
    );
    expect(JSON.stringify(result)).not.toContain(placeholder);
  });

  // 送信形式へ変換する前に削除される孤立ツール結果の画像（30 枚）は数えない。残る 50 枚はすべて保持。
  it('does not count orphan tool results removed before wire conversion', () => {
    const result = convertMessages(
      normalizeMessagesForAPI([
        makeUserMsg([
          { type: 'tool_result', tool_use_id: 'orphan', content: images(30) },
          ...images(50),
        ]),
      ]),
    );
    expect(imageUrls(result)).toHaveLength(50);
  });

  // 非画像対応モデルでは、上限による削除ではなく NON_VISION_IMAGE_PLACEHOLDER への置き換えになる
  // （上限用のプレースホルダーは出ない）。
  it('preserves non-vision placeholders instead of trimming image-only turns', () => {
    const result = convertMessages(
      normalizeMessagesForAPI([makeUserMsg(images(51))]),
      false,
      { supportsVision: false },
    );
    expect(imageUrls(result)).toEqual([]);
    expect(JSON.stringify(result)).toContain(NON_VISION_IMAGE_PLACEHOLDER);
    expect(JSON.stringify(result)).not.toContain(placeholder);
  });
});

// 【補足】normalizeMessagesForAPI（実行時の Message[] → 標準リクエスト形式）の個々の規則を検証する。
// 実装側の主な手順: 内部用メッセージの除外 → 同じロールの断片の結合 → 思考ブロックの整理 →
// 空白だけの assistant の除去 → system-reminder の tool_result への折り込み → 画像の置換と検証 →
// エラーになったツール結果の非テキスト除去。入力の配列は変更しない。
describe('normalizeMessagesForAPI', () => {
  // 【補足】ツール結果の本文がどんな形（文字列・空文字・テキスト 1 個/複数・空配列）でも中身はそのまま保ち、
  // キャッシュの印（cacheControl）だけが「末尾のメッセージ」へ移っていくことを確認する:
  // 1. 最初の変換: tool 結果が末尾なので印が付く。
  // 2. 次のターンを足して変換: 古い結果から印が外れ、新しい結果に付く。
  // 3. fork で 1 回限りの依頼を足して skipCacheWrite=true で変換: 最後から 2 番目（元の tool 結果）に
  //    印が付き、1. と同一になる。本流のキャッシュをそのまま再利用し、一時的な依頼でキャッシュを汚さない。
  // テスト名の `$name` は、各ケースのオブジェクトの name プロパティを埋め込む vitest の書式。
  it.each([
    { name: 'string', content: 'read output' },
    { name: 'empty string', content: '' },
    { name: 'single text block', content: [{ type: 'text', text: 'one' }] },
    {
      name: 'multiple text blocks',
      content: [
        { type: 'text', text: 'one' },
        { type: 'text', text: 'two' },
      ],
    },
    { name: 'empty blocks', content: [] },
  ] as const)(
    'preserves tool result $name while moving the outer cache breakpoint',
    ({ content }) => {
      const history = [
        makeAssistantMsg([
          { type: 'tool_use', id: 'read', name: 'Read', input: {} },
        ]),
        makeUserMsg([{ type: 'tool_result', tool_use_id: 'read', content }]),
      ];
      const original = structuredClone(history);
      const first = convertMessages(normalizeMessagesForAPI(history));
      expect(first[1]).toEqual({
        ...toolResult('read', content),
        cacheControl: CACHE,
      });

      const next = convertMessages(
        normalizeMessagesForAPI([
          ...history,
          makeAssistantMsg([
            { type: 'tool_use', id: 'next', name: 'Read', input: {} },
          ]),
          makeUserMsg([
            {
              type: 'tool_result',
              tool_use_id: 'next',
              content: 'next output',
            },
          ]),
        ]),
      );
      expect(next[1]).toEqual(toolResult('read', content));
      expect(next[3]).toEqual({
        ...toolResult('next', 'next output'),
        cacheControl: CACHE,
      });
      const fork = convertMessages(
        [
          ...normalizeMessagesForAPI(history),
          { role: 'user', content: 'one-off request' },
        ],
        true,
      );
      expect(fork[1]).toEqual(first[1]);
      expect(fork[2]).toEqual({ role: 'user', content: 'one-off request' });
      expect(history).toEqual(original);
    },
  );

  // 【補足】履歴の準備で data URL の画像ソースやキャッシュ TTL を書き換えない。
  // 保存形式の snake_case（cache_control）が、送信形式の camelCase（cacheControl）に変わるだけ。
  it('历史准备不改写标准 data URL 图片源或缓存 TTL', () => {
    const message = makeUserMsg([
      {
        type: 'image',
        source: { type: 'url', url: 'data:image/png;base64,abc' },
        cache_control: { type: 'ephemeral', ttl: '1h' },
      },
      {
        type: 'text',
        text: 'inspect',
        cache_control: { type: 'ephemeral', ttl: '1h' },
      },
    ]);
    const saved = structuredClone(message);
    expect(normalizeMessagesForAPI([message])[0].content).toEqual([
      {
        type: 'image',
        source: { type: 'url', url: 'data:image/png;base64,abc' },
        cacheControl: { type: 'ephemeral', ttl: '1h' },
      },
      {
        type: 'text',
        text: 'inspect',
        cacheControl: { type: 'ephemeral', ttl: '1h' },
      },
    ]);
    expect(message).toEqual(saved);
  });

  // 空の入力には空配列を返す。
  it('returns empty array for empty input', () => {
    expect(normalizeMessagesForAPI([])).toEqual([]);
  });

  // 【補足】ホスト側（CLI）のユーザー本文（文字列）を、標準のテキストブロック配列に変換する。
  it('将宿主用户正文准备为标准文本块', () => {
    const result = normalizeMessagesForAPI([makeUserMsg('Hello')]);
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'Hello' }],
    });
  });

  // 仮想（virtual）ユーザーメッセージは除外する。
  // 【補足】isVirtual は UI 表示などのためだけに履歴へ入れたメッセージで、モデルには送らない。
  it('virtual user messages are filtered out', () => {
    const msg = makeUserMsg('hidden');
    msg.isVirtual = true;
    expect(normalizeMessagesForAPI([msg])).toEqual([]);
  });

  // 拒否（refusal）を引き起こしたユーザー入力は残し、失敗した assistant 応答は取り除く。
  // 【補足】コンテンツフィルター等で応答が拒否されると、履歴に isContentFilteredMessage=true のマーカーが入る
  // （refusal-context.ts の projectRefusalContext が処理）。途中まで生成された応答とマーカーは送らず、
  // 拒否された入力と次の入力は隣接ユーザーメッセージとして 1 つに結合される（間に改行が入る）。
  it('preserves the refused user prompt while removing the failed assistant response', () => {
    const priorUser = makeUserMsg('prior prompt');
    const priorAssistant = makeAssistantMsg([
      { type: 'text', text: 'prior response' },
    ]);
    const refusedUser = makeUserMsg('refused prompt');
    const partialAssistant = makeAssistantMsg(
      [{ type: 'text', text: 'partial refused response' }],
      { stop_reason: 'refusal' },
    );
    const refusalMarker = makeAssistantMsg([
      { type: 'text', text: 'content filtered' },
    ]);
    refusalMarker.isContentFilteredMessage = true;
    const nextUser = makeUserMsg('next prompt');

    const result = normalizeMessagesForAPI([
      priorUser,
      priorAssistant,
      refusedUser,
      partialAssistant,
      refusalMarker,
      nextUser,
    ]);

    expect(result).toEqual([
      {
        role: 'user',
        content: [{ type: 'text', text: 'prior prompt' }],
      },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'prior response' }],
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'refused prompt\n' },
          { type: 'text', text: 'next prompt' },
        ],
      },
    ]);
  });

  // 拒否された応答の前と途中で「完結した」ツールの事実（呼び出しと結果の組）は残す。
  // 【補足】同じ message.id（'refusal-response'）の応答群のうち、結果がある tool-b の呼び出しは残し、
  // 本文 'failed explanation'・マーカー・対応する呼び出しの無い 'stale-orphan' の結果は送らない。
  // ツールが実際に実行された（ファイルが書き換わったかもしれない）事実をモデルが失わないようにするため。
  it('preserves closed tool facts from before and during the refused response', () => {
    const refusedUser = makeUserMsg('complete the task');
    const toolA = makeAssistantMsg([
      { type: 'tool_use', id: 'tool-a', name: 'Read', input: {} },
    ]);
    const toolAResult = makeUserMsg([
      {
        type: 'tool_result',
        tool_use_id: 'tool-a',
        content: 'known result',
      },
    ]);
    const refusedText = makeAssistantMsg(
      [{ type: 'text', text: 'failed explanation' }],
      { id: 'refusal-response', stop_reason: null },
    );
    const toolB = makeAssistantMsg(
      [{ type: 'tool_use', id: 'tool-b', name: 'Write', input: {} }],
      { id: 'refusal-response', stop_reason: 'refusal' },
    );
    const toolBResult = makeUserMsg([
      {
        type: 'tool_result',
        tool_use_id: 'tool-b',
        content: 'unknown outcome',
        is_error: true,
      },
      {
        type: 'tool_result',
        tool_use_id: 'stale-orphan',
        content: 'must not survive projection',
        is_error: true,
      },
    ]);
    const refusalMarker = makeAssistantMsg([
      { type: 'text', text: 'content filtered' },
    ]);
    refusalMarker.isContentFilteredMessage = true;

    const result = normalizeMessagesForAPI([
      refusedUser,
      toolA,
      toolAResult,
      refusedText,
      toolB,
      toolBResult,
      refusalMarker,
    ]);

    expect(result).toHaveLength(5);
    expect(textAt(result[0])).toBe('complete the task');
    expect(
      byRole(result, 'assistant').map((message) => message.toolCalls),
    ).toEqual([[call('tool-a', 'Read')], [call('tool-b', 'Write')]]);
    expect(byRole(result, 'tool')).toEqual([
      toolResult('tool-a', 'known result'),
      {
        role: 'tool',
        toolCallId: 'tool-b',
        isError: true,
        content: 'unknown outcome',
      },
    ]);
    expect(JSON.stringify(result)).not.toContain('failed explanation');
    expect(JSON.stringify(result)).not.toContain('content filtered');
    expect(JSON.stringify(result)).not.toContain('stale-orphan');
  });

  // ツール以外のユーザー本文は残し、孤立したツール結果だけを取り除く。
  it('preserves non-tool user content while removing only orphaned tool results', () => {
    const user = makeUserMsg('complete the task');
    const tool = makeAssistantMsg(
      [{ type: 'tool_use', id: 'tool-mixed', name: 'Write', input: {} }],
      { stop_reason: 'refusal' },
    );
    const mixedResult = makeUserMsg([
      {
        type: 'tool_result',
        tool_use_id: 'tool-mixed',
        content: 'unknown outcome',
        is_error: true,
      },
      {
        type: 'tool_result',
        tool_use_id: 'stale-orphan',
        content: 'must not survive projection',
        is_error: true,
      },
      { type: 'text', text: 'Keep this user continuation.' },
    ]);
    const refusalMarker = makeAssistantMsg([
      { type: 'text', text: 'content filtered' },
    ]);
    refusalMarker.isContentFilteredMessage = true;

    const result = normalizeMessagesForAPI([
      user,
      tool,
      mixedResult,
      refusalMarker,
    ]);

    expect(result.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'user',
    ]);
    expect(result.slice(2)).toEqual([
      {
        role: 'tool',
        toolCallId: 'tool-mixed',
        isError: true,
        content: 'unknown outcome',
      },
      {
        role: 'user',
        content: [{ type: 'text', text: 'Keep this user continuation.' }],
      },
    ]);
    expect(JSON.stringify(result)).not.toContain('stale-orphan');
  });

  // 拒否された応答の中の、結果の無いツール呼び出しは削除する。結果を捏造（合成）はしない。
  it('removes an unpaired tool from a refused response without inventing a result', () => {
    const user = makeUserMsg('complete the task');
    const orphanTool = makeAssistantMsg(
      [{ type: 'tool_use', id: 'orphan', name: 'Write', input: {} }],
      { stop_reason: 'refusal' },
    );
    const refusalMarker = makeAssistantMsg([
      { type: 'text', text: 'content filtered' },
    ]);
    refusalMarker.isContentFilteredMessage = true;

    expect(normalizeMessagesForAPI([user, orphanTool, refusalMarker])).toEqual([
      {
        role: 'user',
        content: [{ type: 'text', text: 'complete the task' }],
      },
    ]);
  });

  // 【補足】返答の本文だけでは refusal と判定しない。旧形式のテキストマーカー（定型の謝罪文）にも対応しない。
  // 判定は isContentFilteredMessage などの構造化フラグだけで行うため、普通の assistant として残る。
  it('仅凭回复正文不判定 refusal，不兼容旧文本标记', () => {
    const user = makeUserMsg('complete the task');
    const legacyMarker = makeAssistantMsg([
      {
        type: 'text',
        text: "Sorry, I'm unable to answer this question for now. Let's change the topic!",
      },
    ]);

    const result = normalizeMessagesForAPI([user, legacyMarker]);
    expect(result.map((message) => message.role)).toEqual([
      'user',
      'assistant',
    ]);
    expect(textAt(result[1])).toBe(
      legacyMarker.message.content[0].type === 'text'
        ? legacyMarker.message.content[0].text
        : '',
    );
  });

  // 隣接するユーザーメッセージは 1 つに結合する（多くの API は同じロールの連続を許さないため）。
  it('adjacent user messages are merged', () => {
    const result = normalizeMessagesForAPI([
      makeUserMsg('part1'),
      makeUserMsg('part2'),
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].content).toHaveLength(2);
  });

  // 最後の assistant の末尾にある thinking ブロックを取り除く。
  // 【補足】末尾の思考だけが残った状態で送ると、プロバイダーによっては不正な形式として拒否されるため【推測】。
  it('trailing thinking blocks stripped from last assistant', () => {
    const result = normalizeMessagesForAPI([
      makeAssistantMsg([
        { type: 'text', text: 'answer' },
        { type: 'thinking', thinking: 'thought', signature: 'sig' },
      ]),
    ]);
    expect(result[0].content).toHaveLength(1);
    expect(blocks(result[0])[0].type).toBe('text');
  });

  // thinking だけで構成される assistant はまるごと削除する。
  it('all-thinking assistant is removed entirely', () => {
    const result = normalizeMessagesForAPI([
      makeAssistantMsg([
        { type: 'thinking', thinking: 'thought', signature: '' },
      ]),
    ]);
    expect(result).toHaveLength(0);
  });

  // 同じ message.id に思考以外の兄弟メッセージがあれば、thinking だけの assistant も残す。
  // 【補足】1 つの API 応答がストリーミング中に複数の履歴メッセージへ分割保存されることがあり、
  // 同じ id の断片に見える本文があれば、その思考は孤立した断片ではなく応答の一部とみなす。
  it('keeps thinking-only assistant when same message.id has non-thinking sibling', () => {
    const thinkingOnly = makeAssistantMsg(
      [{ type: 'thinking', thinking: 'thought', signature: 'sig' }],
      { id: 'msg-with-sibling' },
    );
    const visibleSibling = makeAssistantMsg(
      [{ type: 'text', text: 'visible answer' }],
      { id: 'msg-with-sibling' },
    );

    const result = normalizeMessagesForAPI([
      thinkingOnly,
      makeUserMsg('separator'),
      visibleSibling,
    ]);

    expect(result).toHaveLength(3);
    expect(result[0].role).toBe('assistant');
    expect(blocks(result[0])[0].type).toBe('thinking');
    expect(textAt(result[2])).toBe('visible answer');
  });

  // 他のプロバイダー由来の推論メタデータは取り除き、見える内容は残す。
  // 【補足】署名（signature）や暗号化された推論（redacted_thinking）、reasoning アイテムは生成したプロバイダー
  // でしか検証・利用できず、別プロバイダーへ送るとエラーになる。そこで思考の本文は通常の text に変換し、
  // 暗号文や ID は送らない。判定は実装上 targetCustomProviderId と、元メッセージの modelSource /
  // customProviderId の比較で行われる（targetModel は現在の実装では参照されていない）。
  it('removes foreign reasoning metadata while preserving visible context', () => {
    const result = normalizeMessagesForAPI(
      [
        makeAssistantMsg(
          [
            {
              type: 'thinking',
              thinking: 'Visible reasoning.',
              signature: 'provider-signature',
              reasoning_item: {
                id: 'reasoning-id',
                summary: [{ type: 'summary_text', text: 'Provider summary.' }],
              },
            },
            {
              type: 'redacted_thinking',
              data: 'encrypted-reasoning',
              reasoning_item: { id: 'reasoning-id' },
            },
            { type: 'text', text: 'Visible answer.' },
          ],
          { model: 'source-model' },
        ),
        makeUserMsg('continue'),
      ],
      {
        targetModel: 'target-model',
        targetCustomProviderId: 'target-provider',
      },
    );

    expect(result[0]).toEqual({
      role: 'assistant',
      content: [
        { type: 'text', text: 'Visible reasoning.' },
        { type: 'text', text: 'Visible answer.' },
      ],
    });
    expect(JSON.stringify(result)).not.toContain('provider-signature');
    expect(JSON.stringify(result)).not.toContain('encrypted-reasoning');
    expect(JSON.stringify(result)).not.toContain('reasoning-id');
  });

  // 生成したのと同じモデルへ送る場合は推論メタデータ（署名）を残す。
  // 【補足】targetCustomProviderId を指定していないので「別プロバイダー」とは判定されない。
  it('preserves reasoning metadata for the producing model', () => {
    const result = normalizeMessagesForAPI(
      [
        makeAssistantMsg(
          [
            {
              type: 'thinking',
              thinking: 'Visible reasoning.',
              signature: 'provider-signature',
            },
            { type: 'text', text: 'Visible answer.' },
          ],
          { model: 'same-model' },
        ),
        makeUserMsg('continue'),
      ],
      { targetModel: 'same-model' },
    );

    expect(blocks(result[0])[0]).toMatchObject({
      type: 'thinking',
      signature: 'provider-signature',
    });
  });

  // 同じカスタムプロバイダー内でモデルだけが違う場合は、推論メタデータを残す。
  it('preserves reasoning metadata when models differ within the same custom provider', () => {
    const assistant = makeAssistantMsg(
      [
        {
          type: 'thinking',
          thinking: 'Visible reasoning.',
          signature: 'provider-signature',
        },
        { type: 'text', text: 'Visible answer.' },
      ],
      { model: 'provider-model' },
    );
    assistant.modelSource = 'custom';
    assistant.customProviderId = 'gateway';
    const result = normalizeMessagesForAPI(
      [assistant, makeUserMsg('continue')],
      {
        targetModel: 'gateway/other-model',
        targetCustomProviderId: 'gateway',
      },
    );

    expect(blocks(result[0])[0]).toMatchObject({
      type: 'thinking',
      signature: 'provider-signature',
    });
  });

  // カスタムプロバイダー同士が同じモデル ID を使っていても、プロバイダーが違えば推論メタデータを取り除く。
  // 【補足】モデル名ではなくプロバイダー ID で判定することを確認している。
  it('removes reasoning metadata when custom providers share a wire model ID', () => {
    const assistant = makeAssistantMsg(
      [
        {
          type: 'thinking',
          thinking: 'Visible reasoning.',
          signature: 'provider-a-signature',
        },
        {
          type: 'redacted_thinking',
          data: 'provider-a-encrypted-reasoning',
        },
        { type: 'text', text: 'Visible answer.' },
      ],
      { model: 'shared-model' },
    );
    assistant.modelSource = 'custom';
    assistant.customProviderId = 'provider-a';

    const result = normalizeMessagesForAPI(
      [assistant, makeUserMsg('continue')],
      {
        targetModel: 'provider-b/shared-model',
        targetCustomProviderId: 'provider-b',
      },
    );

    expect(result[0]).toEqual({
      role: 'assistant',
      content: [
        { type: 'text', text: 'Visible reasoning.' },
        { type: 'text', text: 'Visible answer.' },
      ],
    });
    expect(JSON.stringify(result)).not.toContain('provider-a-signature');
    expect(JSON.stringify(result)).not.toContain(
      'provider-a-encrypted-reasoning',
    );
  });

  // 【補足】直結（端末から直接接続する）プロバイダーを切り替えたとき、見える思考だけの応答はテキストとして残す。
  // 思考だけの assistant は通常削除されるが、ここではテキスト化して文脈を失わないようにする
  // （実装側コメント: プロバイダーのメタデータを先に分離し、切り替え後も見える推論テキストは思考の断片として削除しない）。
  it('切换直连 provider 时将仅含可见 reasoning 的响应保留为文本', () => {
    const assistant = makeAssistantMsg(
      [
        {
          type: 'thinking',
          thinking: 'Visible reasoning.',
          signature: 'source-signature',
        },
      ],
      { model: 'provider-model' },
    );
    assistant.modelSource = 'custom';
    assistant.customProviderId = 'source-provider';

    const result = normalizeMessagesForAPI(
      [assistant, makeUserMsg('continue')],
      {
        targetModel: 'gateway/provider-model',
        targetCustomProviderId: 'gateway',
      },
    );

    expect(blocks(result[0])[0]).toEqual({
      type: 'text',
      text: 'Visible reasoning.',
    });
    expect(JSON.stringify(result)).not.toContain('source-signature');
  });

  // 【補足】targetCustomProviderId を指定しない（サーバー経由でルーティングされる）送信先では、
  // 元がプラットフォーム（platform）でもカスタム（custom）でも、推論メタデータをそのまま残す。
  // 保存形式の reasoning_item が送信形式の reasoning に名前を変えて運ばれること、入力が変更されないことも確認する。
  it.each([
    ['platform', undefined],
    ['custom', 'gateway'],
  ] as const)(
    'preserves %s reasoning for a server-routed target',
    (source, providerId) => {
      const assistant = makeAssistantMsg(
        [
          {
            type: 'thinking',
            thinking: 'Visible reasoning.',
            signature: 'signature',
            reasoning_item: {
              id: 'reasoning-id',
              summary: [{ type: 'summary_text', text: 'Summary.' }],
            },
          },
          { type: 'redacted_thinking', data: 'encrypted-reasoning' },
          { type: 'text', text: 'Visible answer.' },
        ],
        { model: 'source-model' },
      );
      if (source === 'custom') assistant.modelSource = 'custom';
      assistant.customProviderId = providerId;
      const original = structuredClone(assistant);
      const result = normalizeMessagesForAPI(
        [assistant, makeUserMsg('continue')],
        { targetModel: 'server-target-model' },
      );
      expect(result[0].content).toEqual([
        {
          type: 'thinking',
          thinking: 'Visible reasoning.',
          signature: 'signature',
          reasoning: {
            id: 'reasoning-id',
            summary: [{ type: 'summary_text', text: 'Summary.' }],
          },
        },
        { type: 'redacted_thinking', data: 'encrypted-reasoning' },
        { type: 'text', text: 'Visible answer.' },
      ]);
      expect(assistant).toEqual(original);
    },
  );

  // 送信先が直結のカスタムプロバイダーなら、プラットフォーム由来の推論メタデータを取り除く。
  it('cleans platform reasoning for a direct custom-provider target', () => {
    const result = normalizeMessagesForAPI(
      [
        makeAssistantMsg(
          [
            {
              type: 'thinking',
              thinking: 'Visible reasoning.',
              signature: 'platform-signature',
            },
            { type: 'text', text: 'Visible answer.' },
          ],
          { model: 'provider-model' },
        ),
        makeUserMsg('continue'),
      ],
      {
        targetModel: 'gateway/provider-model',
        targetCustomProviderId: 'gateway',
      },
    );

    expect(result[0].content[0]).toEqual({
      type: 'text',
      text: 'Visible reasoning.',
    });
    expect(JSON.stringify(result)).not.toContain('platform-signature');
  });

  // 空白だけの assistant は削除し、その結果隣り合ったユーザーメッセージを結合する。
  it('whitespace-only assistant is removed and adjacent users merged', () => {
    const result = normalizeMessagesForAPI([
      makeUserMsg('u1'),
      makeAssistantMsg([{ type: 'text', text: '\n\n' }]),
      makeUserMsg('u2'),
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].role).toBe('user');
  });

  // 末尾以外の空の assistant には '[No message content]' というプレースホルダーを入れる。
  // 【補足】空の assistant を送ると拒否されるが、削除すると user/assistant の交互が崩れるため。
  // 末尾の assistant は（続きを書かせる prefill 用途で）空のままでもよい。
  it('empty non-trailing assistant gets placeholder', () => {
    const result = normalizeMessagesForAPI([
      makeAssistantMsg([]),
      makeUserMsg('follow-up'),
    ]);
    expect(textAt(result[0])).toBe('[No message content]');
  });

  // 添付（attachment）メッセージを展開する。
  // 【補足】attachment は日付変更やファイル内容など、CLI がモデルへ伝える付加情報。
  // normalizeAttachmentForAPI でユーザー向けテキストなどに展開される。
  it('attachment messages are expanded', () => {
    const result = normalizeMessagesForAPI([
      makeUserMsg('hello'),
      makeAttachmentMsg({
        type: 'date_change',
        newDate: '2024-01-02',
      }),
    ]);
    // attachment expands and merges with preceding user message
    // 添付は展開され、直前のユーザーメッセージと結合される
    expect(result).toHaveLength(1);
    expect(result[0].role).toBe('user');
    const text = blocks(result[0])
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('');
    expect(text).toContain('hello');
  });

  // 展開前に、生の画像添付の位置を並べ替える。
  // 【補足】画像添付はユーザー入力の後ろに記録されるが、送信時はユーザーのテキストより前に画像が来る
  // （imageIndex < promptIndex）ように並べ替えられる。
  it('reorders raw image attachments before expansion', () => {
    const result = normalizeMessagesForAPI([
      makeUserMsg('please inspect'),
      makeAttachmentMsg({
        type: 'image_file',
        filename: '/tmp/screenshot.png',
        displayPath: '/tmp/screenshot.png',
        mediaType: 'image/png',
        base64: 'abc',
      }),
      makeAssistantMsg([{ type: 'text', text: 'I can inspect that' }]),
    ]);

    expect(result).toHaveLength(2);
    const content = blocks(result[0]);
    const imageIndex = content.findIndex((block) => block.type === 'image');
    const promptIndex = content.findIndex(
      (block) => block.type === 'text' && block.text === 'please inspect',
    );
    expect(imageIndex).toBeGreaterThan(-1);
    expect(promptIndex).toBeGreaterThan(imageIndex);
  });

  // タスクのリマインダー（task_reminder 添付）を、現在のユーザー入力より前に移動する。
  // 【補足】未完了タスクの一覧を、最新の指示より前の文脈として渡すため（最新の指示が最後に来るように）。
  it('moves task reminders before the current user input', () => {
    const result = normalizeMessagesForAPI([
      makeUserMsg('continue current work'),
      makeAttachmentMsg({
        type: 'task_reminder',
        content: [
          {
            id: '1',
            subject: 'Pending work',
            description: 'Continue the work',
            status: 'pending',
            blocks: [],
            blockedBy: [],
          },
        ],
        itemCount: 1,
      }),
    ]);

    const projectedText = result
      .flatMap((message) =>
        blocks(message).flatMap((block) =>
          block.type === 'text' ? [block.text] : [],
        ),
      )
      .join('\n');
    const promptIndex = projectedText.indexOf('continue current work');
    const reminderIndex = projectedText.indexOf('#1. [pending] Pending work');
    expect(promptIndex).toBeGreaterThanOrEqual(0);
    expect(reminderIndex).toBeLessThan(promptIndex);
  });
});

// ===========================================================================
// convertMessages integration — Message[] input
// convertMessages の結合テスト — Message[] を入力とする場合
// ===========================================================================

// 【補足】実際の送信経路と同じく normalizeMessagesForAPI → convertMessages の順に通したときの検証。
describe('convertMessages with Message[] input', () => {
  // 添付を展開し、正しく交互に並んだメッセージを生成する。
  // 【補足】tool 以外で同じロールが連続していたら例外で失敗させる（tool は連続してよい）。
  it('expands attachment and produces valid alternating messages', () => {
    const messages: Message[] = [
      makeAssistantMsg([
        { type: 'tool_use', id: 'tu-1', name: 'read', input: {} },
      ]),
      makeUserMsg([
        {
          type: 'tool_result',
          tool_use_id: 'tu-1',
          content: 'file content',
          is_error: false,
        },
      ]),
      makeUserMsg('supplementary'),
      makeAttachmentMsg({
        type: 'date_change',
        newDate: '2024-01-02',
      }),
      makeUserMsg('next prompt'),
    ];
    // normalizeMessagesForAPI first, then convertMessages (wire path)
    // まず normalizeMessagesForAPI、続いて convertMessages（送信経路）
    const normalized = normalizeMessagesForAPI(messages);
    const result = convertMessages(normalized);
    for (let i = 1; i < result.length; i++) {
      if (result[i].role === result[i - 1].role && result[i].role !== 'tool') {
        throw new Error(`Adjacent same-role at index ${i}: ${result[i].role}`);
      }
    }
  });

  // 末尾の思考を取り除いてプロバイダー向けメッセージに変換する。
  it('strips trailing thinking and converts to provider messages', () => {
    const messages: Message[] = [
      makeUserMsg('think hard'),
      makeAssistantMsg([
        { type: 'thinking', thinking: 'let me think', signature: '' },
        { type: 'text', text: 'My answer' },
      ]),
    ];
    // normalizeMessagesForAPI strips trailing thinking (which is NOT trailing here since text follows)
    // normalizeMessagesForAPI は末尾の思考を取り除く（ただしこの例では後ろに text があるので末尾ではない）
    const normalized = normalizeMessagesForAPI(messages);
    const result = convertMessages(normalized);
    const assistants = result.filter((m) => m.role === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0].content).toBeTruthy();
  });

  // tool_result の後の内部 system-reminder は、ユーザーターンを作らずに tool 結果へ折り込む。
  // 【補足】ツール結果の直後に <system-reminder> だけのユーザーメッセージがあると、tool → user という余計な
  // ターンが増える。そこでツール結果の本文末尾に空行を挟んで連結し、メッセージは assistant と tool の 2 つになる。
  it('folds internal system-reminder after tool_result without emitting a user turn', () => {
    const messages: Message[] = [
      makeAssistantMsg([
        { type: 'tool_use', id: 'tu-1', name: READ_FILE_TOOL_NAME, input: {} },
      ]),
      makeUserMsg([
        {
          type: 'tool_result',
          tool_use_id: 'tu-1',
          content: 'file content',
          is_error: false,
        },
      ]),
      makeUserMsg('<system-reminder>internal hint</system-reminder>'),
    ];

    const normalized = normalizeMessagesForAPI(messages);
    const result = convertMessages(normalized);

    expect(result.map((msg) => msg.role)).toEqual(['assistant', 'tool']);
    expect(result[1]).toEqual({
      role: 'tool',
      toolCallId: 'tu-1',
      content: 'file content\n\n<system-reminder>internal hint</system-reminder>',
      cacheControl: CACHE,
    });
  });
});

// ===========================================================================
// normalizeMessagesForAPI — new feature tests
// normalizeMessagesForAPI — 新機能のテスト
// ===========================================================================

// 【補足】joinTextAtSeam: 隣接ユーザーメッセージを結合するとき、継ぎ目（seam）がテキスト同士なら
// 前のテキストの末尾に改行を足し、2 つの入力の文が繋がって読めてしまうのを防ぐ（例: '2 + 2' と '3 + 3'）。
// 継ぎ目の片方が画像なら改行は足さない。
describe('normalizeMessagesForAPI — joinTextAtSeam', () => {
  // ユーザーメッセージを結合するとき、隣り合うテキストブロックの間に改行を入れる。
  it('inserts \\n between adjacent text blocks when merging users', () => {
    const result = normalizeMessagesForAPI([
      makeUserMsg('2 + 2'),
      makeUserMsg('3 + 3'),
    ]);
    expect(result).toHaveLength(1);
    // Two text blocks, but the first should have \n appended
    // テキストブロックは 2 つのまま。ただし 1 つ目の末尾に改行が付く
    expect(blocks(result[0])).toHaveLength(2);
    expect(textAt(result[0])).toBe('2 + 2\n');
    expect(textAt(result[0], 1)).toBe('3 + 3');
  });

  // 継ぎ目が「テキスト → 画像」なら改行を入れない。
  it('does not insert \\n when seam is text-image', () => {
    const result = normalizeMessagesForAPI([
      makeUserMsg('hello'),
      makeUserMsg([
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'abc' },
        },
      ]),
    ]);
    expect(result).toHaveLength(1);
    expect(textAt(result[0])).toBe('hello');
    expect(blocks(result[0])[1].type).toBe('image');
  });

  // 継ぎ目が「画像 → テキスト」なら改行を入れない。
  it('does not insert \\n when seam is image-text', () => {
    const result = normalizeMessagesForAPI([
      makeUserMsg([
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'abc' },
        },
      ]),
      makeUserMsg('after image'),
    ]);
    expect(result).toHaveLength(1);
    expect(blocks(result[0])[0].type).toBe('image');
    expect(textAt(result[0], 1)).toBe('after image');
  });
});

// 【補足】<system-reminder> は CLI がモデルへ渡す内部向けの注意書き（フックの結果や中断の通知など）。
// ツール結果の直後に来たものは独立したユーザーターンにせず、最後の tool_result の本文へ
// 空行を挟んで連結（折り込み）する。tool → user という余計なターンを増やさないため。
describe('normalizeMessagesForAPI — system-reminder tool_result folding', () => {
  // system-reminder のテキストを最後の tool_result に折り込む。
  it('folds system-reminder text siblings into the last tool_result', () => {
    const result = normalizeMessagesForAPI([
      makeUserMsg([
        {
          type: 'tool_result',
          tool_use_id: 'tu-1',
          content: 'result text',
          is_error: false,
        },
      ]),
      makeUserMsg('<system-reminder>internal hint</system-reminder>'),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0]).toEqual(
      toolResult(
        'tu-1',
        'result text\n\n<system-reminder>internal hint</system-reminder>',
      ),
    );
  });

  // 間に挟まった thinking だけの assistant が除去された後でも、system-reminder を折り込む。
  // 【補足】除去によって tool_result と reminder が隣接するので、手順の順序が正しいことの確認になる。
  it('folds system-reminder after filtering an intervening thinking-only assistant', () => {
    const result = normalizeMessagesForAPI([
      makeUserMsg([
        {
          type: 'tool_result',
          tool_use_id: 'tu-1',
          content: 'result text',
          is_error: false,
        },
      ]),
      makeAssistantMsg([
        { type: 'thinking', thinking: 'orphaned thought', signature: 'sig' },
      ]),
      makeUserMsg('<system-reminder>internal hint</system-reminder>'),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0]).toEqual(
      toolResult(
        'tu-1',
        'result text\n\n<system-reminder>internal hint</system-reminder>',
      ),
    );
  });

  // ストリーム復旧後の履歴で、合成結果を追加せずに呼び出しと結果の対応を保つ。
  // 【補足】ストリーム中断時、実行されなかった呼び出しには履歴専用の結果（'Error: Tool was not executed'）が
  // 記録される。それがあるので convertMessages は 'stream truncated' の中断結果を新たに補わず、
  // 末尾の system-reminder はその結果に折り込まれる。
  it('keeps stream-recovery history paired without synthetic results', () => {
    // Settled call, then a history-only placeholder for an undispatched call
    // with empty input, then the request-level reminder.
    // 完了した呼び出し、続いて未送出の呼び出し（入力は空）に対する履歴専用のプレースホルダー、
    // 最後にリクエスト単位のリマインダー。
    const normalized = normalizeMessagesForAPI([
      makeAssistantMsg([
        { type: 'tool_use', id: 'a', name: 'Write', input: { path: 'a' } },
      ]),
      makeUserMsg([
        {
          type: 'tool_result',
          tool_use_id: 'a',
          content: 'written once',
          is_error: false,
        },
      ]),
      makeAssistantMsg([
        { type: 'tool_use', id: 'unfinished', name: 'Write', input: {} },
      ]),
      makeUserMsg([
        {
          type: 'tool_result',
          tool_use_id: 'unfinished',
          content: 'Error: Tool was not executed',
          is_error: true,
        },
      ]),
      makeUserMsg('<system-reminder>interrupted</system-reminder>'),
    ]);
    expect(normalized.map((m) => m.role)).toEqual([
      'assistant',
      'tool',
      'assistant',
      'tool',
    ]);
    const wire = convertMessages(normalized);
    expect(wire.map((m) => m.role)).toEqual([
      'assistant',
      'tool',
      'assistant',
      'tool',
    ]);
    expect(wire[2]).toMatchObject({
      toolCalls: [
        { id: 'unfinished', name: 'Write', arguments: '{}' },
      ],
    });
    expect(wire[3]).toMatchObject({
      toolCallId: 'unfinished',
      isError: true,
      content: expect.stringContaining('Error: Tool was not executed'),
      cacheControl: CACHE,
    });
    expect(JSON.stringify(wire)).not.toContain('stream truncated');
  });

  // 本物のユーザーテキストは tool_result に折り込まず、後続の独立したユーザーメッセージとして残す。
  it('keeps real user text as a sibling after tool_result', () => {
    const result = normalizeMessagesForAPI([
      makeUserMsg([
        {
          type: 'tool_result',
          tool_use_id: 'tu-1',
          content: 'result text',
          is_error: false,
        },
      ]),
      makeUserMsg('now explain'),
    ]);

    expect(result).toEqual([
      toolResult('tu-1', 'result text'),
      { role: 'user', content: [{ type: 'text', text: 'now explain' }] },
    ]);
  });
});

// 【補足】prependUserContext（packages/harness/core/src/prompts/context-injection.ts）は、現在日付などの
// 起動時コンテキストを履歴の先頭にユーザーメッセージとして差し込む。
describe('prependUserContext + normalizeMessagesForAPI', () => {
  // 正規化の前に起動時コンテキストを先頭に入れるので、隣接するユーザーターンとして結合される。
  // 【補足】結合後の 1 つ目のブロックは '# currentDate' を含むコンテキストで、末尾は
  // '</system-reminder>' + 空行で終わり、2 つ目のブロック（フックの通知）と区切られる。
  it('prepends startup context before normalization so adjacent user turns merge', () => {
    const messages = prependUserContext(
      [makeUserMsg('<system-reminder>hook success</system-reminder>')],
      { currentDate: "Today's date is 2026-05-13." },
    );

    const result = normalizeMessagesForAPI(messages);

    expect(result).toHaveLength(1);
    expect(result[0].role).toBe('user');
    expect(result[0].content).toEqual([
      expect.objectContaining({
        type: 'text',
        text: expect.stringContaining('# currentDate'),
      }),
      { type: 'text', text: '<system-reminder>hook success</system-reminder>' },
    ]);
    expect(textAt(result[0])).toMatch(/<\/system-reminder>\n\n$/);
  });
});

// 【補足】normalizeToolInputForAPI: 履歴の tool_use 入力から、UI やハーネスが実行時に付けた
// 内部用フィールド（ツールの API スキーマに無いもの）を除いてからモデルへ送り返す。
// スキーマに無いフィールドを見せると、モデルが次回それを真似て不正な引数を作る恐れがあるため【推測】。
describe('normalizeMessagesForAPI — normalizeToolInputForAPI', () => {
  // tool_use の入力から modified_by_user と ai_proposed_content を取り除く。
  // 【補足】これらは Edit / WriteFile でユーザーが提案内容を修正したときに付く内部フィールド。
  // 元の履歴メッセージは変更しないことも確認している。
  it('strips modified_by_user and ai_proposed_content from tool_use inputs', () => {
    const assistantMsg = makeAssistantMsg([
      {
        type: 'tool_use',
        id: 'tu-strip',
        name: EDIT_TOOL_NAME,
        input: {
          file_path: '/test.ts',
          old_string: 'a',
          new_string: 'b',
          replace_all: true,
          modified_by_user: true,
          ai_proposed_content: 'original',
        },
      },
    ]);
    const result = normalizeMessagesForAPI([assistantMsg]);
    expect(byRole(result, 'assistant')[0].toolCalls).toEqual([
      call(
        'tu-strip',
        EDIT_TOOL_NAME,
        JSON.stringify({
          file_path: '/test.ts',
          old_string: 'a',
          new_string: 'b',
          replace_all: true,
        }),
      ),
    ]);
    expect(assistantMsg.message.content[0]).toMatchObject({
      input: {
        replace_all: true,
        modified_by_user: true,
        ai_proposed_content: 'original',
      },
    });
  });

  // 履歴に記録された旧形式の Edit 引数（allow_multiple）はそのまま残す（生の JSON があってもなくても）。
  // 【補足】過去の呼び出しを勝手に書き換えると、履歴の再送内容が変わりキャッシュが効かなくなるため【推測】。
  it.each([false, true])('keeps legacy Edit args as recorded in history (with raw JSON: %s)', (hasRawInput) => {
    const input = {
      file_path: '/test.ts',
      old_string: 'a',
      new_string: 'b',
      allow_multiple: true,
    };
    const assistantMsg = makeAssistantMsg([
      {
        type: 'tool_use',
        id: 'tu-legacy-edit',
        name: EDIT_TOOL_NAME,
        input,
        ...(hasRawInput ? { inputJson: JSON.stringify(input) } : {}),
      },
    ]);
    const result = normalizeMessagesForAPI([assistantMsg]);
    expect(byRole(result, 'assistant')[0].toolCalls).toEqual([
      call('tu-legacy-edit', EDIT_TOOL_NAME, JSON.stringify(input)),
    ]);
  });

  // ExitPlanMode の確認用フィールド（plan / approved / permissionMode / feedback など）は取り除き、
  // スキーマ上のフィールド（allowedPrompts）は残す。
  it('strips ExitPlanMode confirmation fields but keeps schema fields', () => {
    const assistantMsg = makeAssistantMsg([
      {
        type: 'tool_use',
        id: 'tu-plan',
        name: EXIT_PLAN_MODE_TOOL_NAME,
        input: {
          allowedPrompts: [{ tool: 'Bash', prompt: 'npm test' }],
          plan: 'internal plan text',
          approved: true,
          permissionMode: 'acceptEdits',
          feedback: 'looks good',
          planWasEdited: true,
        },
      },
    ]);
    const result = normalizeMessagesForAPI([assistantMsg]);
    expect(byRole(result, 'assistant')[0].toolCalls).toEqual([
      call(
        'tu-plan',
        EXIT_PLAN_MODE_TOOL_NAME,
        JSON.stringify({
          allowedPrompts: [{ tool: 'Bash', prompt: 'npm test' }],
        }),
      ),
    ]);
  });
});

// 【補足】replayableToolArguments: 履歴の tool_use を再送するときの arguments（JSON 文字列）を決める。
// - 正しいオブジェクトの JSON（inputJson）があれば、バイト単位でそのまま再送（キャッシュの一致を保つ）
// - 壊れた JSON は再送せず、解析失敗の証拠（UNPARSED_TOOL_INPUT マーカー）を持つ input を JSON 化して送る
// 壊れた引数をそのまま送ると、以降すべてのリクエストがプロバイダーに拒否され、セッションが復旧不能になる。
describe('normalizeMessagesForAPI — replayableToolArguments', () => {
  // 【補足】途中で切れた JSON（閉じ引用符と閉じ括弧が無い）と、それを parseToolInput した場合の失敗マーカー。
  const malformedInputJson = '{"content": "# doc\\ntruncated';
  const markerInput = {
    [UNPARSED_TOOL_INPUT]: {
      reason: 'json_parse',
      raw: malformedInputJson,
      length: malformedInputJson.length,
    },
  };

  // 正しい inputJson はそのまま再送し、リクエスト履歴を安定させる。
  it('replays valid inputJson verbatim to keep the request history stable', () => {
    const assistantMsg = makeAssistantMsg([
      {
        type: 'tool_use',
        id: 'tu-valid',
        name: READ_FILE_TOOL_NAME,
        input: { file_path: '/a.ts' },
        inputJson: '{"file_path":"/a.ts"}',
      },
    ]);
    const result = normalizeMessagesForAPI([assistantMsg]);
    expect(byRole(result, 'assistant')[0].toolCalls).toEqual([
      call('tu-valid', READ_FILE_TOOL_NAME, '{"file_path":"/a.ts"}'),
    ]);
  });

  // 壊れた inputJson は、無害化した失敗マーカーのオブジェクトに置き換える。
  it('replaces malformed inputJson with the sanitized marker object', () => {
    const assistantMsg = makeAssistantMsg([
      {
        type: 'tool_use',
        id: 'call_bad',
        name: 'Write',
        input: markerInput,
        inputJson: malformedInputJson,
      },
    ]);
    const result = normalizeMessagesForAPI([assistantMsg]);
    const projected = byRole(result, 'assistant')[0].toolCalls?.[0];
    expect(projected?.name).toBe('Write');
    // 回传参数必须是合法 JSON 对象，且保留解析失败证据。
    // 送り返す引数は正しい JSON オブジェクトでなければならず、かつ解析失敗の証拠を保持する。
    expect(() => JSON.parse(projected?.arguments ?? '')).not.toThrow();
    expect(JSON.parse(projected?.arguments ?? '')).toEqual(markerInput);
  });

  // 壊れた呼び出しを含むセッション全体を、最初から最後まで再送可能に保つ。
  // 【補足】実際に起きた障害の再現: Write の引数が途中で切れたまま記録されたセッションでも、
  // 全ツール呼び出しの arguments が JSON として解析できるオブジェクトになっていること。
  it('keeps a full broken session replayable end to end', () => {
    const history: Message[] = [
      makeUserMsg('write the doc'),
      makeAssistantMsg([
        {
          type: 'tool_use',
          id: 'call_d5b9f46dec8b4373a633889e',
          name: 'Write',
          input: markerInput,
          inputJson: malformedInputJson,
        },
      ]),
      makeUserMsg([
        {
          type: 'tool_result',
          tool_use_id: 'call_d5b9f46dec8b4373a633889e',
          content: 'Error: tool execution failed',
          is_error: true,
        },
      ]),
      makeAssistantMsg([{ type: 'text', text: '继续失败说明' }]),
      makeUserMsg('继续'),
    ];
    const result = normalizeMessagesForAPI(history);
    const toolCalls = byRole(result, 'assistant').flatMap(
      (message) => message.toolCalls ?? [],
    );
    expect(toolCalls).toHaveLength(1);
    for (const toolCall of toolCalls) {
      expect(() => JSON.parse(toolCall.arguments)).not.toThrow();
      expect(JSON.parse(toolCall.arguments)).toBeTypeOf('object');
    }
  });

  // inputJson が空文字なら、input をシリアライズしたものを使う。
  it('falls back to the serialized input when inputJson is empty', () => {
    const assistantMsg = makeAssistantMsg([
      {
        type: 'tool_use',
        id: 'tu-empty',
        name: 'Bash',
        input: {},
        inputJson: '',
      },
    ]);
    const result = normalizeMessagesForAPI([assistantMsg]);
    expect(byRole(result, 'assistant')[0].toolCalls).toEqual([
      call('tu-empty', 'Bash', '{}'),
    ]);
  });
  // 【補足】input が欠けた旧形式の履歴でも安全に再送できること。[inputJson, 期待する arguments]:
  // 正しい JSON は空白も含めてそのまま、壊れた JSON・空文字・未定義は '{}' になる。
  it.each([
    ['{ "file_path" : "/a.ts" }', '{ "file_path" : "/a.ts" }'],
    ['{"broken"', '{}'],
    ['', '{}'],
    [undefined, '{}'],
  ])(
    'replays legacy missing input safely (inputJson=%s)',
    (inputJson, expected) => {
      const assistantMsg = makeAssistantMsg([
        {
          type: 'tool_use',
          id: 'legacy',
          name: READ_FILE_TOOL_NAME,
          input: undefined as unknown as Record<string, unknown>,
          inputJson,
        },
      ]);
      const result = normalizeMessagesForAPI([assistantMsg]);
      expect(byRole(result, 'assistant')[0].toolCalls?.[0]?.arguments).toBe(
        expected,
      );
    },
  );

  // 【補足】JSON として正しくてもオブジェクトでない値は、ツール引数として決して再送せず '{}' にする。
  it.each(['null', '[]', '"text"', '42', 'true'])(
    'never replays non-object tool JSON %s',
    (inputJson) => {
      const assistantMsg = makeAssistantMsg([
        {
          type: 'tool_use',
          id: 'non-object',
          name: READ_FILE_TOOL_NAME,
          input: {},
          inputJson,
        },
      ]);
      const result = normalizeMessagesForAPI([assistantMsg]);
      expect(byRole(result, 'assistant')[0].toolCalls?.[0]?.arguments).toBe(
        '{}',
      );
    },
  );
});

// 【補足】ストリーミング中、1 つの API 応答（同じ message.id）が複数の assistant メッセージに分かれて
// 保存されることがある（例: 思考 → ツール呼び出し）。その間にツール結果のユーザーメッセージが
// 挟まっていても、同じ id の断片を前方の assistant へまとめ直す（mergeAssistantFragments）。
describe('normalizeMessagesForAPI — assistant backward merge', () => {
  // 【補足】message.id（API 応答の ID）を指定して assistant メッセージを作るヘルパー。
  function makeAssistantMsgWithId(
    content: AssistantMessage['message']['content'],
    messageId: string,
  ): AssistantMessage {
    const msg = makeAssistantMsg(content);
    msg.message = { ...msg.message, id: messageId };
    return msg;
  }

  // tool_result のユーザーメッセージを挟んでいても、同じ message.id の assistant を 1 つにまとめる。
  it('merges non-adjacent assistants with same message.id across tool_result user', () => {
    const a1 = makeAssistantMsgWithId(
      [{ type: 'text', text: 'part1' }],
      'msg-A',
    );
    const toolResult = makeUserMsg([
      {
        type: 'tool_result',
        tool_use_id: 'tu-1',
        content: 'result',
        is_error: false,
      },
    ]);
    const a2 = makeAssistantMsgWithId(
      [{ type: 'text', text: 'part2' }],
      'msg-A',
    );

    const result = normalizeMessagesForAPI([a1, toolResult, a2]);
    // Should merge a1 and a2 into one assistant message
    // a1 と a2 は 1 つの assistant メッセージにまとめられるはず
    const assistants = result.filter(
      (m: { role: string }) => m.role === 'assistant',
    );
    expect(assistants).toHaveLength(1);
    expect(assistants[0].content).toHaveLength(2);
    expect(textAt(assistants[0])).toBe('part1');
    expect(textAt(assistants[0], 1)).toBe('part2');
  });

  // message.id が異なる assistant はまとめない。
  it('does not merge assistants with different message.id', () => {
    const a1 = makeAssistantMsgWithId(
      [{ type: 'text', text: 'first' }],
      'msg-A',
    );
    const toolResult = makeUserMsg([
      {
        type: 'tool_result',
        tool_use_id: 'tu-1',
        content: 'result',
        is_error: false,
      },
    ]);
    const a2 = makeAssistantMsgWithId(
      [{ type: 'text', text: 'second' }],
      'msg-B',
    );

    const result = normalizeMessagesForAPI([a1, toolResult, a2]);
    const assistants = result.filter(
      (m: { role: string }) => m.role === 'assistant',
    );
    expect(assistants).toHaveLength(2);
  });
});

// 【補足】履歴中の画像の検証と置き換え。送れない画像が 1 枚でもあるとリクエスト全体が拒否されるため、
// - データが失われた画像（保存時に data が欠けたもの）→ 説明テキストに置換
// - 非対応形式（SVG。base64 でも URL の拡張子でも判定）→ 対応形式を示す説明テキストに置換
// - サイズ上限（5MB）を超える base64 画像 → 'Image(s) exceed API size limit' の例外を投げる
// といった処理を、ユーザーメッセージ直下とツール結果内の両方について確認する。
describe('normalizeMessagesForAPI — validateImagesForAPI', () => {
  // 会話記録（transcript）上でデータを失った base64 画像をテキストに置き換える。
  // 【補足】`as unknown as {...}` で、data の無い不正な source をあえて型チェックをすり抜けて作っている。
  it('replaces a base64 image whose transcript entry lost its data with text', () => {
    const msg = makeUserMsg([
      {
        type: 'image',
        source: {
          type: 'base64',
          media_type: 'image/png',
          path: 'C:/attachments/lost.png',
        } as unknown as { type: 'base64'; media_type: string; data: string },
      },
    ]);

    const result = normalizeMessagesForAPI([msg]);
    expect(result[0].content).toEqual([
      {
        type: 'text',
        text: '[Image omitted: image data is missing from the transcript.]',
      },
    ]);
  });

  // 同じメッセージ内の別の画像ブロックがデータを失っていても、正常な base64 画像は残す。
  // 【補足】壊れた 1 枚のためにメッセージ全体を捨てず、ブロック単位で置き換える（例外も投げない）。
  it('keeps a base64 image whose sibling block in the same message lost its data', () => {
    const msg = makeUserMsg([
      { type: 'text', text: 'Files mentioned by the user:' },
      {
        type: 'image',
        source: {
          type: 'base64',
          media_type: 'image/png',
          data: 'iVBORw0KGgo=',
          path: 'C:/attachments/kept.png',
        } as unknown as { type: 'base64'; media_type: string; data: string },
      },
      {
        type: 'image',
        source: {
          type: 'base64',
          media_type: 'image/png',
          path: 'C:/attachments/lost.png',
        } as unknown as { type: 'base64'; media_type: string; data: string },
      },
    ]);

    expect(() => normalizeMessagesForAPI([msg])).not.toThrow();
    expect(normalizeMessagesForAPI([msg])[0].content).toEqual([
      { type: 'text', text: 'Files mentioned by the user:' },
      {
        type: 'image',
        source: {
          type: 'base64',
          mediaType: 'image/png',
          data: 'iVBORw0KGgo=',
        },
      },
      {
        type: 'text',
        text: '[Image omitted: image data is missing from the transcript.]',
      },
    ]);
  });

  // ツール結果の中にあるデータ欠落の base64 画像もテキストに置き換える。
  it('replaces data-less base64 images nested in tool results with text', () => {
    const msg = makeUserMsg([
      {
        type: 'tool_result',
        tool_use_id: 'tu-lost',
        content: [
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: 'image/png',
            } as unknown as { type: 'base64'; media_type: string; data: string },
          },
        ],
      },
    ]);

    expect(() => normalizeMessagesForAPI([msg])).not.toThrow();
    expect(byRole(normalizeMessagesForAPI([msg]), 'tool')[0].content).toEqual([
      {
        type: 'text',
        text: '[Image omitted: image data is missing from the transcript.]',
      },
    ]);
  });

  // 履歴に残っている非対応の SVG 画像をテキストに置き換える。
  it('replaces an unsupported historical SVG image with text', () => {
    const msg = makeUserMsg([
      {
        type: 'image',
        source: {
          type: 'base64',
          media_type: 'image/svg+xml',
          data: 'PHN2Zz48L3N2Zz4=',
        },
      },
    ]);

    expect(normalizeMessagesForAPI([msg])).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: '[Unsupported image omitted: image/svg+xml. Supported formats are PNG, JPEG, GIF, and WebP.]',
          },
        ],
      },
    ]);
  });

  // ツール結果の中にある非対応の SVG 画像も置き換える。
  it('replaces unsupported SVG images nested in tool results', () => {
    const msg = makeUserMsg([
      {
        type: 'tool_result',
        tool_use_id: 'tu-svg',
        content: [
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: 'image/svg+xml',
              data: 'PHN2Zz48L3N2Zz4=',
            },
          },
        ],
      },
    ]);

    const result = normalizeMessagesForAPI([msg]);
    expect(byRole(result, 'tool')[0].content).toEqual([
      {
        type: 'text',
        text: '[Unsupported image omitted: image/svg+xml. Supported formats are PNG, JPEG, GIF, and WebP.]',
      },
    ]);
  });

  // URL（拡張子 .svg、クエリ文字列付き）で指定された履歴中の SVG 画像もテキストに置き換える。
  it('replaces an unsupported historical SVG URL with text', () => {
    const msg = makeUserMsg([
      {
        type: 'image',
        source: {
          type: 'url',
          url: 'https://assets.example.test/diagram.svg?revision=1',
        },
      },
    ]);

    expect(normalizeMessagesForAPI([msg])[0].content).toEqual([
      {
        type: 'text',
        text: '[Unsupported image omitted: image/svg+xml. Supported formats are PNG, JPEG, GIF, and WebP.]',
      },
    ]);
  });

  // サイズ上限を超える base64 画像では例外を投げる。
  // 【補足】黙って捨てると、ユーザーが送った画像がなぜ無視されたか分からないため、呼び出し側へエラーを伝える【推測】。
  it('throws for oversized base64 images', () => {
    // Create a base64 string larger than 5MB
    // 5MB を超える base64 文字列を作る
    const oversizedData = 'A'.repeat(6 * 1024 * 1024);
    const msg = makeUserMsg([
      {
        type: 'image',
        source: {
          type: 'base64',
          media_type: 'image/png',
          data: oversizedData,
        },
      },
    ]);
    expect(() => normalizeMessagesForAPI([msg])).toThrow(
      /Image\(s\) exceed API size limit/,
    );
  });

  // サイズ上限内の画像なら例外は出ない。
  it('passes for images within size limit', () => {
    const smallData = 'A'.repeat(100);
    const msg = makeUserMsg([
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: smallData },
      },
    ]);
    expect(() => normalizeMessagesForAPI([msg])).not.toThrow();
  });

  // ツール結果内の大きすぎる画像でも例外を投げ、メッセージにブロックの位置（image[1]）を含める。
  it('throws for oversized base64 images nested in tool_result content', () => {
    const oversizedData = 'A'.repeat(6 * 1024 * 1024);
    const msg = makeUserMsg([
      {
        type: 'tool_result',
        tool_use_id: 'tu-oversized',
        content: [
          { type: 'text', text: 'Screenshot' },
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: 'image/png',
              data: oversizedData,
            },
          },
        ],
      },
    ]);

    expect(() => normalizeMessagesForAPI([msg])).toThrow(
      /Image\(s\) exceed API size limit.*image\[1\]/,
    );
  });

  // エラーのツール結果の画像は、非テキストを除去する前にサイズ検証される。
  // 【補足】手順の順序（検証 → エラー結果の非テキスト除去）を固定するテスト。is_error の結果でも
  // 大きすぎる画像があれば例外になる。
  it('validates error tool_result images before stripping non-text content', () => {
    const oversizedData = 'A'.repeat(6 * 1024 * 1024);
    const msg = makeUserMsg([
      {
        type: 'tool_result',
        tool_use_id: 'tu-error-oversized',
        is_error: true,
        content: [
          { type: 'text', text: 'Error screenshot' },
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: 'image/png',
              data: oversizedData,
            },
          },
        ],
      },
    ]);

    expect(() => normalizeMessagesForAPI([msg])).toThrow(
      /Image\(s\) exceed API size limit.*image\[1\]/,
    );
  });
});

// 【補足】過去に「[API Error: Image was too large.]」のような画像起因の API エラーが出た場合、
// その原因となった画像を次回以降のリクエストから取り除く（取り除かないと同じエラーを繰り返す）。
// ただし対象は厳密に絞る: エラーメッセージの直前にある meta ユーザーメッセージ（isMeta: CLI が自動で
// 付けたメッセージ）だけで、assistant や通常のユーザーメッセージを越えては探さない（buildRawStripTargets）。
// エラーメッセージ自体もモデルには送らない。
describe('normalizeMessagesForAPI — raw error stripTargets precision', () => {
  // 【補足】正確に判定できる画像エラーに対応する meta 画像メッセージだけを掃除する。
  // エラー直前の 1 枚目の画像は削除され、エラーより後の 2 枚目の画像は残る。
  it('仅清理精确图片错误对应的 meta 图片消息', () => {
    const userWithImage1 = makeUserMsg([
      {
        type: 'image',
        source: { type: 'url', url: 'https://example.com/1.png' },
      },
      { type: 'text', text: 'prompt1' },
    ]);
    userWithImage1.isMeta = true;

    const errorMsg = makeUserMsg([
      {
        type: 'text',
        text: '[API Error: Image was too large.]',
      },
    ]);
    errorMsg.isMeta = true;

    const assistant = makeAssistantMsg([
      { type: 'text', text: 'sorry about that' },
    ]);
    const userWithImage2 = makeUserMsg([
      {
        type: 'image',
        source: { type: 'url', url: 'https://example.com/2.png' },
      },
      { type: 'text', text: 'prompt2' },
    ]);
    userWithImage2.isMeta = true;

    const result = normalizeMessagesForAPI([
      userWithImage1,
      errorMsg,
      assistant,
      userWithImage2,
    ]);

    const users = result.filter((m: { role: string }) => m.role === 'user');
    expect(blocks(users[0]).some((block) => block.type === 'image')).toBe(
      false,
    );
    expect(blocks(users[1]).some((block) => block.type === 'image')).toBe(true);
  });

  // 間に assistant メッセージがあれば、それを越えて画像を取り除かない。
  it('does not strip across an intervening assistant message', () => {
    const userWithImage = makeUserMsg([
      {
        type: 'image',
        source: { type: 'url', url: 'https://example.com/image.png' },
      },
      { type: 'text', text: 'analyze this' },
    ]);
    userWithImage.isMeta = true;
    const assistant = makeAssistantMsg([
      { type: 'text', text: 'partial response' },
    ]);
    const errorMsg = makeUserMsg([
      {
        type: 'text',
        text: '[API Error: Image was too large.]',
      },
    ]);
    errorMsg.isMeta = true;

    const result = normalizeMessagesForAPI([
      userWithImage,
      assistant,
      errorMsg,
    ]);
    const firstUser = result.find((m: { role: string }) => m.role === 'user');
    expect(blocks(firstUser).some((block) => block.type === 'image')).toBe(
      true,
    );
  });

  // 判定できない曖昧な API エラー文（'media too large'）では取り除かない。
  // 【補足】無関係な画像を誤って消さないよう、既知の正確な文言だけを対象にしている。
  it('does not strip for unrecognized broad API error text', () => {
    const userWithImage = makeUserMsg([
      {
        type: 'image',
        source: { type: 'url', url: 'https://example.com/image.png' },
      },
      { type: 'text', text: 'analyze this' },
    ]);
    userWithImage.isMeta = true;
    const errorMsg = makeUserMsg([
      { type: 'text', text: '[API Error: media too large]' },
    ]);
    errorMsg.isMeta = true;

    const result = normalizeMessagesForAPI([userWithImage, errorMsg]);
    expect(blocks(result[0]).some((block) => block.type === 'image')).toBe(
      true,
    );
  });

  // 正確な画像エラーでも、ユーザー自身が送った（meta ではない）メッセージの画像は取り除かない。
  it('does not strip exact media errors from non-meta user messages', () => {
    const userWithImage = makeUserMsg([
      {
        type: 'image',
        source: { type: 'url', url: 'https://example.com/image.png' },
      },
      { type: 'text', text: 'analyze this' },
    ]);
    const errorMsg = makeUserMsg([
      {
        type: 'text',
        text: '[API Error: Image was too large.]',
      },
    ]);
    errorMsg.isMeta = true;

    const result = normalizeMessagesForAPI([userWithImage, errorMsg]);
    expect(blocks(result[0]).some((block) => block.type === 'image')).toBe(
      true,
    );
  });
});

// 【補足】sanitizeErrorToolResults: エラーになったツール結果からテキスト以外（画像など）を取り除く。
describe('normalizeMessagesForAPI — sanitizeErrorToolResults', () => {
  // is_error のツール結果からテキスト以外の内容を取り除く。
  it('strips non-text content from is_error tool_results', () => {
    const assistantMsg = makeAssistantMsg([
      { type: 'tool_use', id: 'tu-err', name: 'Read', input: {} },
    ]);
    const userMsg = makeUserMsg([
      {
        type: 'tool_result',
        tool_use_id: 'tu-err',
        is_error: true,
        content: [
          { type: 'text', text: 'Error occurred' },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: 'img' },
          },
        ],
      },
    ]);

    const result = normalizeMessagesForAPI([assistantMsg, userMsg]);
    expect(byRole(result, 'tool')).toEqual([
      {
        role: 'tool',
        toolCallId: 'tu-err',
        isError: true,
        content: [{ type: 'text', text: 'Error occurred' }],
      },
    ]);
  });
});

// 【補足】MCP（Model Context Protocol: 外部ツールサーバーを接続する仕組み）のツール呼び出しには、
// 履歴上で表示用のメタデータ（mcpInfo: サーバー名やツールの元の表示名）が付く。これは UI 用なので
// モデルへ送る履歴には含めず、ツール名・引数・結果は変えないことを確認する。
describe('MCP original names in model history', () => {
  // 【補足】2 つの呼び出し形式で確認する: 正規化済みの MCP ツール名を直接呼ぶ形と、汎用の mcp_call に
  // toolName と arguments を包んで渡す形。検証内容:
  // 1. 送信用の toolCalls / tool 結果が期待どおりで、表示名（中国語のサーバー名・ツール名）を含まない
  // 2. 元の履歴は変更されない（JSON 文字列で比較）
  // 3. 何度変換しても同じ結果になり、mcpInfo の無い履歴を変換した場合とも一致する（キャッシュの安定性）
  it.each(['mcp__demo__u_611aec98eddc', 'mcp_call'])(
    'omits %s display metadata without changing the model history',
    (name) => {
      const input =
        name === 'mcp_call'
          ? {
              toolName: 'mcp__demo__u_611aec98eddc',
              arguments: { id: 'demo-001' },
            }
          : { id: 'demo-001' };
      const block = {
        type: 'tool_use' as const,
        id: 'mcp-call',
        name,
        input,
      };
      const hostAssistant = makeAssistantMsg([
        {
          ...block,
          mcpInfo: { serverName: '转换服务', toolName: '文档格式转换_查询' },
        },
      ]);
      const history = [
        hostAssistant,
        makeUserMsg([
          {
            type: 'tool_result',
            tool_use_id: block.id,
            content: 'server response',
            is_error: true,
          },
        ]),
      ];
      const saved = JSON.stringify(history);
      const projected = normalizeMessagesForAPI(history);
      expect(byRole(projected, 'assistant')[0].toolCalls).toEqual([
        call(block.id, name, JSON.stringify(input)),
      ]);
      expect(byRole(projected, 'tool')).toEqual([
        {
          role: 'tool',
          toolCallId: block.id,
          content: 'server response',
          isError: true,
        },
      ]);
      expect(JSON.stringify(projected)).not.toContain('转换服务');
      expect(JSON.stringify(projected)).not.toContain('文档格式转换_查询');
      expect(JSON.stringify(history)).toBe(saved);
      expect(normalizeMessagesForAPI(history)).toEqual(projected);
      expect(projected).toEqual(
        normalizeMessagesForAPI([
          makeAssistantMsg([{ type: 'tool_use', id: block.id, name, input }]),
          history[1],
        ]),
      );
    },
  );
});
