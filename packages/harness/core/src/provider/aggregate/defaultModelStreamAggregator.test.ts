/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { DefaultModelStreamAggregator } from './defaultModelStreamAggregator.js';
import type {
  ModelStopReason,
  ModelReasoningMetadata,
  ModelStreamEvent,
} from '../event/modelStreamEvent.js';

// 【補足】このファイルの役割: defaultModelStreamAggregator.ts の DefaultModelStreamAggregator のテスト。
// アグリゲーター（aggregator）は、LLM のストリーミング応答で細切れに届くイベント
// （message_start → content_block_start → content_block_delta… → content_block_stop → message_delta → message_stop）
// を process() で 1 つずつ受け取り、完成したコンテンツブロック（テキスト / 思考 / ツール呼び出し）に組み立てる。
//   - process(event) の戻り値: そのイベントで「完成」したブロック等の通知イベント（content_block_complete 等）の配列
//   - getPartialResult(): 途中経過のスナップショット（完成済み blocks と、未完成の openBlocks）
//   - getResult(): 最終結果。未完成ブロックが残っていれば例外
// 主な利用箇所: provider/modelStreamResponseFactory.ts（プロバイダーのストリームを応答オブジェクトに変換する箇所）。
// テスト名は中国語のため、各テストの直前に日本語で意図を補足する。

// 【補足】思考（reasoning）ブロックに付随するメタデータのテスト用固定値。
// Object.freeze で全階層を凍結し、アグリゲーターがこの値を書き換えない（コピーして扱う）ことも間接的に検証する。
const reasoning: ModelReasoningMetadata = Object.freeze({
  id: 'rs-1',
  type: 'reasoning',
  status: 'completed',
  summary: Object.freeze([
    Object.freeze({ type: 'summary_text', text: '摘要' }),
  ]),
});

// 【補足】describe 名の訳: 「ツール引数の閉じ括弧補修」。
// ツール呼び出し（tool_use）の引数 JSON は input_json_delta で断片的に届く。モデルによっては最後の '}' や ']' を
// 出し忘れることがあるため、アグリゲーターは「足りない閉じ括弧だけを補えば正しい JSON になる」場合に限り補修する。
// ただし補修結果はすぐには確定せず、メッセージの終了理由（stopReason）が 'tool_use'（正常なツール呼び出し終了）
// と分かった時点で初めて完成扱いにする（暫定保持 = 暂存）。
describe('DefaultModelStreamAggregator 工具参数闭合修复', () => {
  // 【補足】ツールブロックを開始 → 引数 JSON（raw）を 1 回送る → ブロックを閉じる、までを行うヘルパー。
  // completions は content_block_stop を処理したときに返された完成通知。
  function stoppedTool(raw: string) {
    const aggregator = new DefaultModelStreamAggregator();
    aggregator.process({
      type: 'content_block_start',
      index: 0,
      contentBlock: { type: 'tool_use', id: 'tool-0', name: 'Read', input: {} },
    });
    aggregator.process({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: raw },
    });
    const completions = aggregator.process({
      type: 'content_block_stop',
      index: 0,
    });
    return { aggregator, completions };
  }

  // 【補足】テスト名の訳: 「コンテナの閉じ括弧だけを補い、正常な tool_use 終了を待ってから引き渡す」。
  // 例: '{"path":"a.ts"' → '}' を補えば { path: 'a.ts' }。文字列中の '}' や ']' やエスケープされた引用符は数えない。
  // 検証の流れ:
  //   1. ブロックを閉じた時点では完成通知なし（補修結果を暫定保持している）、openBlocks に生の inputJson が残る
  //   2. この段階で getResult() は「未完成ブロックあり」で例外
  //   3. stopReason 'tool_use' の message_delta を受けて初めて補修済み input で完成通知が出る
  //   4. 先に取ったスナップショット partial は後の処理で変化しない（独立したコピー）
  it.each([
    ['{"path":"a.ts"', { path: 'a.ts' }],
    ['{"items":[{"value":1', { items: [{ value: 1 }] }],
    [
      '{"text":"braces } ] and \\"quote\\""',
      { text: 'braces } ] and "quote"' },
    ],
  ] as const)('只补容器闭合，并等正常 tool_use 终态后交付 %s', (raw, input) => {
    const { aggregator, completions } = stoppedTool(raw);
    expect(completions).toEqual([]);
    const partial = aggregator.getPartialResult();
    expect(partial.openBlocks.get(0)).toEqual({
      type: 'tool_use',
      id: 'tool-0',
      name: 'Read',
      inputJson: raw,
    });
    expect(() => aggregator.getResult()).toThrow('unclosed content blocks');

    const block = { type: 'tool_use', id: 'tool-0', name: 'Read', input };
    expect(
      aggregator.process({
        type: 'message_delta',
        delta: { stopReason: 'tool_use' },
      }),
    ).toEqual([{ type: 'content_block_complete', index: 0, block }]);
    expect(aggregator.getResult().blocks).toEqual([block]);
    expect(partial.openBlocks.get(0)).toMatchObject({ inputJson: raw });
  });

  // 【補足】テスト名の訳: 「end_turn / refusal で終わった場合は、失敗した元の引数を保持する」。
  // 正常なツール呼び出し終了ではないので補修は採用せず、input は空オブジェクト、inputJson に生の文字列を残す
  // （後段で「引数が壊れていた」ことをエラーとして扱えるようにするため）。
  it.each(['end_turn', 'refusal'] as const)(
    '%s 终态保留原始失败参数',
    (stopReason: ModelStopReason) => {
      const raw = '{"path":"a.ts"';
      const { aggregator } = stoppedTool(raw);
      const block = {
        type: 'tool_use',
        id: 'tool-0',
        name: 'Read',
        input: {},
        inputJson: raw,
      };
      expect(
        aggregator.process({ type: 'message_delta', delta: { stopReason } }),
      ).toEqual([{ type: 'content_block_complete', index: 0, block }]);
      expect(aggregator.getResult().blocks).toEqual([block]);
    },
  );

  // 【補足】テスト名の訳: 「max_tokens（出力上限到達）で終わった場合は未完成ツールを破棄し、完成通知を出さない」。
  // 上限で切れたツール呼び出しは中身が信用できないため実行させない。結果の blocks は空で、stopReason は max_tokens。
  it('max_tokens 终态丢弃未完成工具，不生成完成事件', () => {
    const { aggregator } = stoppedTool('{"path":"a.ts"');
    expect(
      aggregator.process({
        type: 'message_delta',
        delta: { stopReason: 'max_tokens' },
      }),
    ).toEqual([]);
    expect(aggregator.getPartialResult().openBlocks.size).toBe(1);
    expect(aggregator.getResult().blocks).toEqual([]);
    expect(aggregator.getResult().stopReason).toBe('max_tokens');
  });

  // 【補足】テスト名の訳: 「フィールド値・引用符を補ったり、データを削除したりはしない」。
  // 値が欠けている（'{"path":'）、文字列が途中（'"hel'）、リテラルが途中（'tru'）、括弧の対応が不正、末尾カンマ等は、
  // 閉じ括弧の追加だけでは直らないので補修しない。ブロックを閉じた時点で即座に input: {} + 生の inputJson として完成する。
  // 勝手に値を推測して補うと、モデルが意図しない引数でツールを実行してしまう危険があるため。
  it.each([
    '{"path":',
    '{"content":"hel',
    '{"value":tru',
    '{"items":[1,2}',
    '{"path":"a.ts",}',
  ])('不填补字段值、引号或删除数据 %s', (raw) => {
    const { aggregator, completions } = stoppedTool(raw);
    const block = {
      type: 'tool_use',
      id: 'tool-0',
      name: 'Read',
      input: {},
      inputJson: raw,
    };
    expect(completions).toEqual([
      { type: 'content_block_complete', index: 0, block },
    ]);
    aggregator.process({
      type: 'message_delta',
      delta: { stopReason: 'tool_use' },
    });
    expect(aggregator.getResult().blocks).toEqual([block]);
  });

  // 【補足】テスト名の訳: 「補修結果を暫定保持している間も、他の正常なツールブロックは集約できる」。
  // index 1 の正常なツールはすぐ完成通知が出て、暫定保持中の index 0 は stopReason 'tool_use' 到着時に完成する。
  it('修复暂存期间仍可聚合其他合法工具块', () => {
    const { aggregator } = stoppedTool('{"path":"a.ts"');
    aggregator.process({
      type: 'content_block_start',
      index: 1,
      contentBlock: { type: 'tool_use', id: 'tool-1', name: 'List', input: {} },
    });
    expect(
      aggregator.process({ type: 'content_block_stop', index: 1 }),
    ).toEqual([
      {
        type: 'content_block_complete',
        index: 1,
        block: { type: 'tool_use', id: 'tool-1', name: 'List', input: {} },
      },
    ]);
    expect(
      aggregator.process({
        type: 'message_delta',
        delta: { stopReason: 'tool_use' },
      }),
    ).toEqual([
      {
        type: 'content_block_complete',
        index: 0,
        block: {
          type: 'tool_use',
          id: 'tool-0',
          name: 'Read',
          input: { path: 'a.ts' },
        },
      },
    ]);
  });

  // 【補足】テスト名の訳: 「暫定保持中のブロックが閉じた後に届いた遅延引数は拒否する（古い補修結果を使わないため）」。
  it('拒绝暂存关块之后的迟到参数，避免使用过期的修复结果', () => {
    const { aggregator } = stoppedTool('{"path":"a.ts"');
    expect(() =>
      aggregator.process({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: ',"extra":1}' },
      }),
    ).toThrow('after content_block_stop');
  });

  // 【補足】テスト名の訳: 「暫定保持中ツールのブロック index の再利用を拒否する（古い引数を新しいツールに渡さないため）」。
  it('拒绝复用暂存工具的块索引，避免把旧参数交给新工具', () => {
    const { aggregator } = stoppedTool('{"path":"a.ts"');
    expect(() =>
      aggregator.process({
        type: 'content_block_start',
        index: 0,
        contentBlock: {
          type: 'tool_use',
          id: 'different-tool',
          name: 'Write',
          input: {},
        },
      }),
    ).toThrow('index reused');
  });
});

// 【補足】describe 名の訳: 「思考リプレイ用メタデータ」。
// 一部のプロバイダー（OpenAI Responses API 等）は、思考ブロックに id や要約などのメタデータ（reasoning）を付け、
// 次のリクエストでそれを送り返す（リプレイする）ことを求める。そのメタデータがブロックに正しく引き継がれるかを検証する。
describe('DefaultModelStreamAggregator 思考回放元数据', () => {
  // 【補足】テスト名の訳: 「暗号化された思考ブロック（redacted_thinking）のメタデータは完成通知と最終結果に入り、暗号文を二重に保存しない」。
  // redacted_thinking の data が暗号文本体。reasoning 側に encrypted_content として複製されていないことを確認する。
  it('密文块的元数据进入块完成事件与最终结果，不重复存储密文', () => {
    const aggregator = new DefaultModelStreamAggregator();
    aggregator.process({
      type: 'content_block_start',
      index: 0,
      contentBlock: { type: 'redacted_thinking', data: 'cipher', reasoning },
    });
    const block = { type: 'redacted_thinking', data: 'cipher', reasoning };
    expect(
      aggregator.process({ type: 'content_block_stop', index: 0 }),
    ).toEqual([{ type: 'content_block_complete', index: 0, block }]);
    expect(aggregator.getResult().blocks).toEqual([block]);
    expect(reasoning).not.toHaveProperty('encrypted_content');
  });

  // 【補足】テスト名の訳: 「ブロックを閉じるとき（content_block_stop）に届いたメタデータを、蓄積済みの思考テキスト・署名と一緒に保持する」。
  it('关块时到达的元数据与已累积的思考和签名一起保留', () => {
    const aggregator = new DefaultModelStreamAggregator();
    aggregator.process({
      type: 'content_block_start',
      index: 0,
      contentBlock: { type: 'thinking', thinking: '' },
    });
    aggregator.process({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: '思考' },
    });
    aggregator.process({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'signature_delta', signature: 'sig' },
    });
    const block = {
      type: 'thinking',
      thinking: '思考',
      signature: 'sig',
      reasoning,
    };
    expect(
      aggregator.process({ type: 'content_block_stop', index: 0, reasoning }),
    ).toEqual([{ type: 'content_block_complete', index: 0, block }]);
    expect(aggregator.getResult().blocks).toEqual([block]);
  });

  // 【補足】テスト名の訳: 「メタデータの無い思考ブロックは元の形のまま。テキストブロックは思考メタデータを持たない」。
  // テキストブロックの stop に reasoning が付いていても無視される（reasoning プロパティが生えない）ことを確認する。
  it('没有元数据的思考块保持原形状，文本块不承载思考元数据', () => {
    const aggregator = new DefaultModelStreamAggregator();
    aggregator.process({
      type: 'content_block_start',
      index: 0,
      contentBlock: { type: 'thinking', thinking: '' },
    });
    aggregator.process({ type: 'content_block_stop', index: 0 });
    aggregator.process({
      type: 'content_block_start',
      index: 1,
      contentBlock: { type: 'text', text: '' },
    });
    aggregator.process({ type: 'content_block_stop', index: 1, reasoning });
    expect(aggregator.getResult().blocks).toEqual([
      { type: 'thinking', thinking: '' },
      { type: 'text', text: '' },
    ]);
  });
});

// 【補足】describe 名の訳: 「不完全な結果（途中経過スナップショット）」。
// getPartialResult() はストリーム途中（中断時の保存や UI の逐次表示など）に使われる。
// 返すスナップショットが内部状態と独立していること、未完成ブロックを正しい形で表すことを検証する。
describe('DefaultModelStreamAggregator 残缺结果', () => {
  function startText(index: number): ModelStreamEvent {
    return {
      type: 'content_block_start',
      index,
      contentBlock: { type: 'text', text: '' },
    };
  }

  // 【補足】テスト名の訳: 「スナップショットは元の index のまま完成ブロックと未完成ブロックを保持し、完成結果を先回りでキャッシュしない」。
  // ポイント:
  //   - index 7 だけが完成していれば blocks は長さ 8 の疎配列（sparse array）で、キーは '7' だけ
  //   - 未完成の index 2 は openBlocks（Map）に途中のテキストで入る
  //   - 先に取ったスナップショット first は、その後の処理や書き換え（Object.assign）の影響を受けない
  //   - message_stop で出る message_complete の result は getResult() と同一オブジェクト（toBe）
  it('快照按原始 index 保留完整块和未闭合块，不提前缓存完成结果', () => {
    const aggregator = new DefaultModelStreamAggregator();
    aggregator.process(startText(7));
    aggregator.process({
      type: 'content_block_delta',
      index: 7,
      delta: { type: 'text_delta', text: '完成' },
    });
    aggregator.process({ type: 'content_block_stop', index: 7 });
    aggregator.process(startText(2));
    aggregator.process({
      type: 'content_block_delta',
      index: 2,
      delta: { type: 'text_delta', text: '前半' },
    });
    const first = aggregator.getPartialResult();
    expect(first.openBlocks).toEqual(new Map([[2, { type: 'text', text: '前半' }]]));
    expect(first.openBlocks.has(7)).toBe(false);
    expect(first.blocks[7]).toEqual({ type: 'text', text: '完成' });
    expect(first.blocks).toHaveLength(8);
    expect(Object.keys(first.blocks)).toEqual(['7']);
    expect(() => aggregator.getResult()).toThrow('unclosed content blocks');

    aggregator.process({
      type: 'content_block_delta',
      index: 2,
      delta: { type: 'text_delta', text: '后半' },
    });
    aggregator.process({ type: 'content_block_stop', index: 2 });
    expect(aggregator.getPartialResult().openBlocks.size).toBe(0);
    expect(aggregator.getResult().blocks[2]).toEqual({
      type: 'text',
      text: '前半后半',
    });
    expect(aggregator.getResult().blocks[7]).toEqual({
      type: 'text',
      text: '完成',
    });
    expect(first.openBlocks.get(2)).toEqual({ type: 'text', text: '前半' });
    expect(Object.keys(first.blocks)).toEqual(['7']);
    const partial = aggregator.getPartialResult();
    expect(partial.blocks).toEqual(aggregator.getResult().blocks);
    expect(partial.blocks).not.toBe(aggregator.getResult().blocks);
    Object.assign(partial.blocks[7], { text: '篡改完整块' });
    expect(aggregator.getPartialResult().blocks[7]).toEqual({ type: 'text', text: '完成' });
    expect(aggregator.getResult().blocks[7]).toEqual({ type: 'text', text: '完成' });
    const complete = aggregator.process({ type: 'message_stop' })[0];
    expect(complete).toEqual({
      type: 'message_complete',
      result: aggregator.getResult(),
    });
    if (complete.type !== 'message_complete')
      throw new Error('缺少消息完成事件');
    expect(complete.result).toBe(aggregator.getResult());
  });

  // 【補足】テスト名の訳: 「正しい JSON でも壊れた JSON でも、未完成のツールブロックは inputJson（生文字列）として表し、
  // ブロックを閉じて初めて input（パース済みオブジェクト）を生成する」。
  // openBlocks の列挙順は開始順（8 → 3）であること、スナップショットの input を書き換えても内部が汚れないことも確認する。
  it('合法和残缺工具 JSON 都投影为残缺块，只有关块后才生成工具输入', () => {
    const aggregator = new DefaultModelStreamAggregator();
    for (const [index, inputJson] of [
      [8, '{"path":"a"}'],
      [3, '{"path":'],
    ] as const) {
      aggregator.process({
        type: 'content_block_start',
        index,
        contentBlock: {
          type: 'tool_use',
          id: `tool-${index}`,
          name: 'Read',
          input: {},
        },
      });
      aggregator.process({
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: inputJson },
      });
    }
    const openBlocks = aggregator.getPartialResult().openBlocks;
    expect([...openBlocks.keys()]).toEqual([8, 3]);
    expect(openBlocks.get(8)).toEqual({
      type: 'tool_use',
      id: 'tool-8',
      name: 'Read',
      inputJson: '{"path":"a"}',
    });
    expect(openBlocks.get(8)).not.toHaveProperty('input');
    expect(openBlocks.get(3)).toEqual({
      type: 'tool_use',
      id: 'tool-3',
      name: 'Read',
      inputJson: '{"path":',
    });
    for (const block of openBlocks.values())
      expect(block).not.toHaveProperty('kind');
    expect(
      aggregator.process({ type: 'content_block_stop', index: 8 }),
    ).toEqual([
      {
        type: 'content_block_complete',
        index: 8,
        block: {
          type: 'tool_use',
          id: 'tool-8',
          name: 'Read',
          input: { path: 'a' },
        },
      },
    ]);
    const partial = aggregator.getPartialResult();
    expect([...partial.openBlocks.keys()]).toEqual([3]);
    expect(partial.blocks[8]).toEqual({
      type: 'tool_use',
      id: 'tool-8',
      name: 'Read',
      input: { path: 'a' },
    });
    const completeTool = partial.blocks[8];
    if (completeTool.type !== 'tool_use') throw new Error('缺少完整工具块');
    completeTool.input['path'] = '篡改';
    expect(aggregator.getPartialResult().blocks[8]).toMatchObject({ input: { path: 'a' } });
    aggregator.process({ type: 'content_block_stop', index: 3 });
    expect(aggregator.getPartialResult().blocks[3]).toEqual({
      type: 'tool_use',
      id: 'tool-3',
      name: 'Read',
      input: {},
      inputJson: '{"path":',
    });
  });

  // 【補足】テスト名の訳: 「空のツール引数（未送信 / 空文字 / 空白のみ / '{}'）は、完成通知と最終結果でいずれも空オブジェクトに統一する」。
  // 引数なしツール（List 等）でモデルによって送り方がまちまちなため、正規化している。%j は JSON 形式での埋め込み。
  it.each([undefined, '', ' \n\t', '{}'])(
    '空工具参数 %j 在完成事件和最终结果中统一为空对象',
    (inputJson) => {
      const aggregator = new DefaultModelStreamAggregator();
      aggregator.process({
        type: 'content_block_start',
        index: 0,
        contentBlock: { type: 'tool_use', id: 'tool-0', name: 'List', input: {} },
      });
      if (inputJson !== undefined) {
        aggregator.process({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: inputJson },
        });
      }
      const block = { type: 'tool_use', id: 'tool-0', name: 'List', input: {} };
      expect(aggregator.process({ type: 'content_block_stop', index: 0 })).toEqual([
        { type: 'content_block_complete', index: 0, block },
      ]);
      expect(aggregator.getResult().blocks).toEqual([block]);
    },
  );

  // 【補足】テスト名の訳: 「オブジェクト以外の JSON（配列・null・数値など）は元の引数文字列を保持し、引数オブジェクトに強制変換しない」。
  // ツール引数は必ずオブジェクトである必要があるため、input: {} とし inputJson に原文を残して後段でエラー扱いできるようにする。
  it.each(['[]', 'null', '42', 'true', '"text"'])(
    '非对象 JSON %s 保留原始参数，不强转为参数对象',
    (inputJson) => {
      const aggregator = new DefaultModelStreamAggregator();
      aggregator.process({
        type: 'content_block_start',
        index: 0,
        contentBlock: { type: 'tool_use', id: 'tool-0', name: 'Read', input: {} },
      });
      aggregator.process({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: inputJson },
      });
      const open = aggregator.getPartialResult().openBlocks.get(0);
      expect(open).toEqual({ type: 'tool_use', id: 'tool-0', name: 'Read', inputJson });
      expect(open).not.toHaveProperty('input');
      const block = { type: 'tool_use', id: 'tool-0', name: 'Read', input: {}, inputJson };
      expect(aggregator.process({ type: 'content_block_stop', index: 0 })).toEqual([
        { type: 'content_block_complete', index: 0, block },
      ]);
      expect(aggregator.getPartialResult().blocks).toEqual([block]);
      expect(aggregator.getResult().blocks).toEqual([block]);
    },
  );

  // 【補足】テスト名の訳: 「スナップショットは思考・署名・暗号文・入れ子のメタデータを独立にコピーし、内部バッファや完成結果を汚さない」。
  // スナップショットや完成通知のオブジェクトを書き換えても（ネストした reasoning.summary まで）、
  // 次に取得する値が元のままであること＝ディープコピーされていることを確認する。
  it('快照独立复制思考、签名、密文和嵌套元数据，不污染缓冲或完成结果', () => {
    const aggregator = new DefaultModelStreamAggregator();
    aggregator.process({
      type: 'content_block_start',
      index: 1,
      contentBlock: { type: 'thinking', thinking: '', reasoning },
    });
    aggregator.process({
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'thinking_delta', thinking: '思考' },
    });
    aggregator.process({
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'signature_delta', signature: 'sig' },
    });
    aggregator.process({
      type: 'content_block_start',
      index: 4,
      contentBlock: { type: 'redacted_thinking', data: '密文', reasoning },
    });
    const openBlocks = aggregator.getPartialResult().openBlocks;
    expect(openBlocks.get(1)).toMatchObject({
      thinking: '思考',
      signature: 'sig',
      reasoning,
    });
    expect(openBlocks.get(4)).toEqual({
      type: 'redacted_thinking',
      data: '密文',
      reasoning,
    });
    const thinking = openBlocks.get(1);
    if (thinking?.type !== 'thinking') throw new Error('缺少残缺思考块');
    Object.assign(thinking, { thinking: '篡改' });
    Object.assign(thinking.reasoning!.summary![0], { text: '篡改摘要' });
    expect(aggregator.getPartialResult().openBlocks.get(1)).toEqual({
      type: 'thinking',
      thinking: '思考',
      signature: 'sig',
      reasoning,
    });
    const [complete] = aggregator.process({
      type: 'content_block_stop',
      index: 1,
    });
    if (complete.type !== 'content_block_complete')
      throw new Error('缺少完整块');
    Object.assign(complete.block, { thinking: '改完成事件' });
    const closedThinking = aggregator.getPartialResult().blocks[1];
    if (closedThinking.type !== 'thinking') throw new Error('缺少完整思考块');
    Object.assign(closedThinking.reasoning!.summary![0], { text: '篡改完整摘要' });
    expect(aggregator.getPartialResult().blocks[1]).toEqual({
      type: 'thinking',
      thinking: '思考',
      signature: 'sig',
      reasoning,
    });
    expect(() => aggregator.getResult()).toThrow('unclosed content blocks');
    aggregator.process({ type: 'content_block_stop', index: 4 });
    expect(aggregator.getResult().blocks[1]).toMatchObject({
      thinking: '思考',
      signature: 'sig',
    });
  });

  // 【補足】テスト名の訳: 「完成メッセージはトークン使用量（usage）と停止理由をフィールド単位で保持する」。
  // message_start と message_delta の usage はフィールドごとにマージされ、undefined の値は既存値（inputTokens: 10）を上書きしない。
  // 0 は有効な値として上書きされる（cacheReadInputTokens: 3 → 0）。
  it('完成消息按字段保留 usage 与停止原因', () => {
    const aggregator = new DefaultModelStreamAggregator();
    aggregator.process({
      type: 'message_start',
      message: {
        id: 'm1',
        model: 'model',
        role: 'assistant',
        usage: { inputTokens: 10, cacheReadInputTokens: 3 },
      },
    });
    aggregator.process({
      type: 'message_delta',
      delta: { stopReason: 'refusal' },
      usage: {
        inputTokens: undefined,
        outputTokens: 2,
        cacheReadInputTokens: 0,
      },
    });
    expect(aggregator.getResult()).toMatchObject({
      messageId: 'm1',
      model: 'model',
      stopReason: 'refusal',
      usage: { inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 0 },
    });
    const partial = aggregator.getPartialResult();
    expect(partial).toEqual({
      messageId: 'm1',
      model: 'model',
      blocks: [],
      openBlocks: new Map(),
      stopReason: 'refusal',
      usage: { inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 0 },
    });
    Object.assign(partial.usage!, { inputTokens: 999 });
    expect(aggregator.getPartialResult().usage?.inputTokens).toBe(10);
    expect(aggregator.getResult().usage?.inputTokens).toBe(10);
  });

  // 【補足】テスト名の訳: 「受信した空のツール引数片（''）はそのまま保持し、それ以前（引数未受信）のスナップショットを汚さない」。
  // 「まだ何も届いていない（inputJson なし）」と「空文字が届いた（inputJson: ''）」を区別している。
  it('已收到的空工具参数片段原样保留，不污染先前未收到参数的快照', () => {
    const aggregator = new DefaultModelStreamAggregator();
    aggregator.process({
      type: 'content_block_start',
      index: 0,
      contentBlock: { type: 'tool_use', id: 'tool-0', name: 'Read', input: {} },
    });
    const first = aggregator.getPartialResult();
    expect(first.openBlocks.get(0)).not.toHaveProperty('inputJson');
    expect(
      aggregator.process({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '' },
      }),
    ).toEqual([]);
    const block = aggregator.getPartialResult().openBlocks.get(0);
    expect(block).toEqual({
      type: 'tool_use',
      id: 'tool-0',
      name: 'Read',
      inputJson: '',
    });
    expect(block).not.toHaveProperty('input');
    expect(first.openBlocks.get(0)).not.toHaveProperty('inputJson');
  });

  // 【補足】describe 名の訳: 「max_tokens による未完成ツールの切り捨て」。
  // 出力上限で途中終了した場合、未完成ツールはエラーにせず破棄し、abandonedToolCalls として記録する。
  // 呼び出し側はこの記録を使って「ツール呼び出しが途中で切れた」ことをユーザーやモデルに伝えられる。
  describe('max_tokens 截断 open tool', () => {
    // 【補足】ツールブロックを開始し、途中までの引数 '{"path":' を送る（閉じない）ヘルパー。
    function startTool(aggregator: DefaultModelStreamAggregator, index: number) {
      aggregator.process({
        type: 'content_block_start',
        index,
        contentBlock: {
          type: 'tool_use',
          id: `tool-${index}`,
          name: 'Read',
          input: {},
        },
      });
      aggregator.process({
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: '{"path":' },
      });
    }

    // 【補足】テスト名の訳: 「未完成ツールを破棄し、テキストは残して正常に完了する」。
    it('丢弃 open tool，保留文本并正常完成', () => {
      const aggregator = new DefaultModelStreamAggregator();
      aggregator.process({
        type: 'content_block_start',
        index: 0,
        contentBlock: { type: 'text', text: '' },
      });
      aggregator.process({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: '已收到正文' },
      });
      aggregator.process({ type: 'content_block_stop', index: 0 });
      startTool(aggregator, 1);
      startTool(aggregator, 2);

      expect(
        aggregator.process({
          type: 'message_delta',
          delta: { stopReason: 'max_tokens' },
        }),
      ).toEqual([]);
      expect(aggregator.getPartialResult().openBlocks.size).toBe(2);
      expect(aggregator.getPartialResult().openBlocks.get(1)).toMatchObject({
        type: 'tool_use',
        id: 'tool-1',
      });

      const result = aggregator.getResult();
      expect(result.stopReason).toBe('max_tokens');
      expect(result.blocks).toEqual([{ type: 'text', text: '已收到正文' }]);
      expect(result.blocks.some((block) => block.type === 'tool_use')).toBe(
        false,
      );
      expect(result.abandonedToolCalls).toEqual([
        { index: 1, id: 'tool-1', name: 'Read' },
        { index: 2, id: 'tool-2', name: 'Read' },
      ]);
    });

    // 【補足】テスト名の訳: 「max_tokens の後にツールの閉じイベントが来ても破棄のまま。完成扱いにしない」。
    it('max_tokens 之后若再收到工具关块仍保持丢弃，不提前完成', () => {
      const aggregator = new DefaultModelStreamAggregator();
      startTool(aggregator, 0);
      expect(
        aggregator.process({
          type: 'message_delta',
          delta: { stopReason: 'max_tokens' },
        }),
      ).toEqual([]);
      expect(
        aggregator.process({
          type: 'content_block_stop',
          index: 0,
        }),
      ).toEqual([]);
      const result = aggregator.getResult();
      expect(result.blocks).toEqual([]);
      expect(result.abandonedToolCalls).toEqual([
        { index: 0, id: 'tool-0', name: 'Read' },
      ]);
    });

    // 【補足】テスト名の訳: 「max_tokens 以外の終了理由では、未完成ツールは引き続きプロトコルエラー扱い」。
    it('非 max_tokens 终态仍把 open tool 视为协议错误', () => {
      const aggregator = new DefaultModelStreamAggregator();
      startTool(aggregator, 0);
      aggregator.process({
        type: 'message_delta',
        delta: { stopReason: 'end_turn' },
      });
      expect(() => aggregator.getResult()).toThrow(
        'Model stream ended with unclosed content blocks',
      );
    });
  });

  // 【補足】テスト名の訳: 「開始直後で delta が無い 4 種のブロック（text / thinking / redacted_thinking / tool_use）は、
  // いずれも標準的な未完成表現を持ち、通知イベントは生成しない」。
  // tool_use は input も inputJson も持たない形になる。スナップショット自体には type プロパティが無いことも確認する。
  it('刚开始但没有 delta 的四种块都有标准残缺载荷，不生成事件', () => {
    const aggregator = new DefaultModelStreamAggregator();
    const starts: ModelStreamEvent[] = [
      {
        type: 'content_block_start',
        index: 0,
        contentBlock: { type: 'text', text: '' },
      },
      {
        type: 'content_block_start',
        index: 1,
        contentBlock: { type: 'thinking', thinking: '' },
      },
      {
        type: 'content_block_start',
        index: 2,
        contentBlock: { type: 'redacted_thinking', data: '密文' },
      },
      {
        type: 'content_block_start',
        index: 3,
        contentBlock: { type: 'tool_use', id: 'tool-3', name: 'Read', input: {} },
      },
    ];
    for (const event of starts) expect(aggregator.process(event)).toEqual([]);
    expect(aggregator.getPartialResult().openBlocks).toEqual(
      new Map([
        [0, { type: 'text', text: '' }],
        [1, { type: 'thinking', thinking: '' }],
        [2, { type: 'redacted_thinking', data: '密文' }],
        [3, { type: 'tool_use', id: 'tool-3', name: 'Read' }],
      ]),
    );
    expect(aggregator.getPartialResult().openBlocks.get(3)).not.toHaveProperty(
      'inputJson',
    );
    expect(aggregator.getPartialResult()).not.toHaveProperty('type');
  });
});
