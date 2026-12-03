/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ModelReasoningMetadata,
  ModelStreamEvent,
} from '../event/modelStreamEvent.js';
import type {
  ModelAbandonedToolCall,
  ModelCompleteEvent,
  ModelContentBlock,
  ModelMessage,
} from '../event/modelCompleteEvent.js';
import type { ModelStreamAggregator } from './modelStreamAggregator.js';
import { isRecord } from '../../utils/markdownUtils.js';
import type {
  ModelPartialBlock,
  ModelPartialMessage,
} from './modelPartialMessage.js';

// 【補足】このファイルの役割: ModelStreamAggregator の唯一の実装。OpenAI 互換・Anthropic・Gemini など
// どのトランスポート（プロバイダー接続方式）でも、まず共通の ModelStreamEvent に変換してからここに流す。
// 主な呼び出し元は provider/modelStreamResponseFactory.ts（ストリームを駆動し、完了イベントを利用側へ転送する）。
// 特に重要なのは「途中で切れたツール呼び出しを実行可能なものとして確定させない」安全策:
// - 停止理由が max_tokens（出力上限で打ち切り）の場合、閉じていない/保留中のツールブロックは完成扱いにせず、
//   abandonedToolCalls（放棄されたツール呼び出し）として報告する
// - content_block_stop の時点ではまだ停止理由が分からないことがあるため、ツール引数 JSON を
//   pendingToolInputs に保留し、message_delta / message_stop で停止理由が確定してから確定させる
// 不完全な引数でファイル書き込み等のツールを実行してしまう事故を防ぐための設計。

/** 聚合器内部的临时接收状态，不作为响应载荷暴露。 */
// （上の中国語 JSDoc の訳）集約器内部の一時的な受信状態。応答のペイロードとしては外部に公開しない。
// 【補足】ブロック 1 つ分の delta を連結していくためのバッファ。kind によって使うフィールドが異なる
// （text=テキスト、thinking/signature=思考と署名、data=暗号化思考、id/name/inputJson=ツール呼び出し）。
interface BlockBuffer {
  kind: ModelContentBlock['type'];
  text?: string;
  thinking?: string;
  signature?: string;
  reasoning?: ModelReasoningMetadata;
  data?: string;
  id?: string;
  name?: string;
  inputJson?: string;
  thoughtSignature?: string;
}

/**
 * The one aggregation implementation shared by every transport: feed raw
 * `ModelStreamEvent` primitives, get aggregate completion events and the
 * final `ModelMessage`. Pure state machine — no queue, no iteration; the
 * driver decides when the produced completion events reach consumers.
 *
 * 日本語
 * すべてのトランスポートで共有される唯一の集約実装。生の `ModelStreamEvent` を渡すと、
 * 集約済みの完了イベントと最終的な `ModelMessage` が得られる。純粋な状態機械（state machine）であり、
 * キューも反復処理も持たない。生成された完了イベントをいつ利用側に届けるかは駆動側（driver）が決める。
 */
export class DefaultModelStreamAggregator implements ModelStreamAggregator {
  private messageId = '';
  private model = '';
  private readonly blocks: ModelContentBlock[] = [];
  private readonly openBlocks = new Map<number, BlockBuffer>();
  private readonly pendingToolInputs = new Map<number, string>();
  private stopReason: ModelMessage['stopReason'];
  private usage: ModelMessage['usage'];
  private result: ModelMessage | undefined;
  // 【補足】状態の意味:
  // - blocks: 閉じて完成したブロック（index 位置に格納。未完成の位置は空き）
  // - openBlocks: content_block_start 済みでまだ確定していないブロックのバッファ（index → BlockBuffer）
  // - pendingToolInputs: content_block_stop は来たが停止理由の確定待ちのツールブロック（index → 閉じ括弧補完済み JSON）
  // - result: getResult() の結果キャッシュ（一度組み立てたら同じオブジェクトを返す）

  // 【補足】イベント種別ごとの処理（switch で分岐。TypeScript は case 内で event の型を自動で絞り込む）。
  process(event: ModelStreamEvent): ModelCompleteEvent[] {
    switch (event.type) {
      case 'message_start':
        this.messageId = event.message.id;
        this.model = event.message.model;
        this.usage = event.message.usage;
        return [];
      case 'content_block_start': {
        // 【補足】保留中のツールブロックと同じ index が再利用されたら、プロバイダーのストリームが不正なので例外にする。
        if (this.pendingToolInputs.has(event.index)) {
          throw new Error(
            'Tool block index reused before pending input was settled',
          );
        }
        const buffer: BlockBuffer = { kind: event.contentBlock.type };
        if (event.contentBlock.type === 'tool_use') {
          buffer.id = event.contentBlock.id;
          buffer.name = event.contentBlock.name;
          buffer.thoughtSignature = event.contentBlock.thoughtSignature;
        }
        if (event.contentBlock.type === 'redacted_thinking') {
          buffer.data = event.contentBlock.data;
        }
        if (
          event.contentBlock.type === 'thinking' ||
          event.contentBlock.type === 'redacted_thinking'
        ) {
          buffer.reasoning = event.contentBlock.reasoning;
        }
        this.openBlocks.set(event.index, buffer);
        return [];
      }
      case 'content_block_delta': {
        // 【補足】差分（delta）を対応するバッファの文字列に連結する。開始されていない index の delta は無視する。
        // stop 後（保留中）のツールブロックにさらに引数が届いた場合は、順序違反として例外にする。
        const b = this.openBlocks.get(event.index);
        if (!b) return [];
        if (this.pendingToolInputs.has(event.index)) {
          throw new Error('Tool input received after content_block_stop');
        }
        switch (event.delta.type) {
          case 'text_delta':
            b.text = (b.text ?? '') + event.delta.text;
            break;
          case 'thinking_delta':
            b.thinking = (b.thinking ?? '') + event.delta.thinking;
            break;
          case 'signature_delta':
            b.signature = (b.signature ?? '') + event.delta.signature;
            break;
          case 'input_json_delta':
            b.inputJson = (b.inputJson ?? '') + event.delta.partial_json;
            break;
          default:
            break;
        }
        return [];
      }
      case 'message_delta': {
        this.stopReason = event.delta.stopReason;
        if (event.usage) {
          // 未上报字段不擦除开始帧或先前帧的用量，明确的零值仍覆盖。
          // （訳）報告されなかった（undefined の）フィールドで、開始フレームや以前のフレームの使用量を消さない。
          // 明示的な 0 は上書きする。
          // 【補足】スプレッド構文 `{ ...a, ...b }` は後ろの b が優先される浅いマージ。undefined の項目を
          // 事前に取り除くことで「値が来た項目だけ上書き」を実現している。
          this.usage = {
            ...this.usage,
            ...Object.fromEntries(
              Object.entries(event.usage).filter(
                ([, value]) => value !== undefined,
              ),
            ),
          };
        }
        // 【補足】message_delta で停止理由が確定するので、保留していたツールブロックをここで確定（または放棄）する。
        return this.flushPendingToolInputs();
      }
      case 'content_block_stop': {
        // 【補足】ブロックを閉じる処理。テキスト・思考ブロックはそのまま完成させる。
        // ツールブロックは次の順で判断する:
        // 1. 既に停止理由が max_tokens なら、引数が途中で切れている恐れがあるので開いたまま残す（実行させない）
        // 2. 引数 JSON の括弧を補えば閉じられる（＝途中で切れている可能性がある）かつ停止理由が未確定か tool_use なら、
        //    pendingToolInputs に保留して停止理由の確定を待つ
        // 3. それ以外（引数が完全な JSON など）は即座に完成させて content_block_complete を返す
        const b = this.openBlocks.get(event.index);
        if (!b) return [];
        if (
          event.reasoning !== undefined &&
          (b.kind === 'thinking' || b.kind === 'redacted_thinking')
        ) {
          b.reasoning = event.reasoning;
        }
        const block = this.assemble(b);
        if (block.type === 'tool_use') {
          if (this.stopReason === 'max_tokens') {
            // Output-limit stop already arrived; keep the tool block open and
            // unexecuted rather than authorizing a truncated call.
            // （訳）出力上限による停止が既に届いている。切り詰められた呼び出しを許可するのではなく、
            // ツールブロックを開いたまま・未実行のまま残す。
            return [];
          }
          if (block.inputJson !== undefined) {
            const inputJson = closeToolInputContainers(block.inputJson);
            if (
              inputJson !== undefined &&
              (this.stopReason === undefined || this.stopReason === 'tool_use')
            ) {
              // 未确认正常终态时保留原始残片，不把断流补成可执行调用。
              // （訳）正常な終了状態が確認できるまでは元の断片を保持し、途中で切れたストリームを
              // 補って実行可能な呼び出しにしてしまわない。
              this.pendingToolInputs.set(event.index, inputJson);
              return [];
            }
          }
        }
        return [this.closeBlock(event.index, block)];
      }
      case 'message_stop': {
        // 【補足】ストリーム終了。残っている保留ツールを処理し、最後に message_complete を付けて返す。
        const completions = this.flushPendingToolInputs();
        const message = this.getResult();
        return [...completions, { type: 'message_complete', result: message }];
      }
      default:
        return [];
    }
  }

  // 【補足】最終メッセージを組み立てる。開いたままのブロックが残っている場合は原則エラー
  // （ストリームが不正に終わった）。例外は「max_tokens で止まり、開いているのがツールブロックだけ」の場合で、
  // そのツール呼び出しは abandonedToolCalls として報告し、blocks には含めない。
  // `??=` で結果をキャッシュし、structuredClone（深いコピー）で内部状態と共有しないオブジェクトを返す。
  getResult(): ModelMessage {
    const openBlocks = [...this.openBlocks.values()];
    const hasOpenNonTool = openBlocks.some((block) => block.kind !== 'tool_use');
    if (
      openBlocks.length > 0 &&
      (this.stopReason !== 'max_tokens' || hasOpenNonTool)
    ) {
      throw new Error('Model stream ended with unclosed content blocks');
    }
    const abandonedToolBlocks =
      this.stopReason === 'max_tokens'
        ? [...this.openBlocks.entries()]
            .sort(([a], [b]) => a - b)
            .flatMap(([index, block]) =>
              block.kind === 'tool_use' ? [{ index, block }] : [],
            )
        : [];
    const abandonedToolCalls: ModelAbandonedToolCall[] =
      abandonedToolBlocks.flatMap(({ index, block }) => {
        const id = block.id ?? '';
        const name = block.name ?? '';
        return id || name ? [{ index, id, name }] : [];
      });
    // An open tool block cut by the output limit cannot be executed. Keep it in
    // the partial snapshot for diagnostics/stream cleanup, but never materialize
    // it in the completed message so the caller can resume the model.
    // （訳）出力上限で切られた開いたままのツールブロックは実行できない。診断やストリームの後片付けのために
    // 部分スナップショットには残すが、完成メッセージには決して含めない。そうすれば呼び出し側はモデルを再開できる。
    // 【補足】filter は配列の空き（hole）を取り除くため。blocks は index 位置に格納しているので、
    // 放棄したツールの位置が空きになっている。
    const blocks =
      abandonedToolBlocks.length > 0
        ? this.blocks.filter(
            (block): block is ModelContentBlock => block !== undefined,
          )
        : this.blocks;
    return (this.result ??= structuredClone({
      messageId: this.messageId,
      model: this.model,
      blocks,
      stopReason: this.stopReason,
      usage: this.usage,
      ...(abandonedToolCalls.length > 0 ? { abandonedToolCalls } : {}),
    }));
  }

  // 【補足】途中経過のスナップショット。完成ブロックに加え、開いているブロックを assemblePartial で
  // 投影したものを openBlocks に入れて返す（エラーを投げない点が getResult と異なる）。
  getPartialResult(): ModelPartialMessage {
    return structuredClone({
      messageId: this.messageId,
      model: this.model,
      blocks: this.blocks,
      openBlocks: new Map(
        [...this.openBlocks].map(([index, buffer]) => [
          index,
          this.assemblePartial(buffer),
        ]),
      ),
      stopReason: this.stopReason,
      usage: this.usage,
    });
  }

  /** @internal 驱动器用于识别挂起中的工具 stop 是否已因 max_tokens 被丢弃。 （駆動側が、保留中のツールの stop が max_tokens のために破棄されたかを判定するのに使う） */
  // 【補足】呼び出し元は provider/modelStreamResponseFactory.ts の flushDeferredEvents()。保留していた
  // ツールの content_block_stop を、max_tokens で破棄された場合は捨てて、後続イベントが詰まらないようにする。
  isToolStopAbandoned(index: number): boolean {
    return (
      this.stopReason === 'max_tokens' &&
      !this.pendingToolInputs.has(index) &&
      this.openBlocks.get(index)?.kind === 'tool_use'
    );
  }

  /** @internal 驱动器用同一后缀补齐增量事件，保持其与完成结果一致。 （駆動側が同じ接尾辞で増分イベントを補い、完成結果と一致させるために使う） */
  // 【補足】例: 受信した引数が `{"a":[1` で、補完後が `{"a":[1]}` なら、接尾辞 `]}` を返す。
  // modelStreamResponseFactory.ts は content_block_stop 時にこの接尾辞を受け取り、そのブロックの stop と
  // 後続イベントを保留（deferredToolStops）して、delta を連結した結果と完成ブロックの内容が食い違わないようにする。
  getPendingToolInputSuffix(index: number): string | undefined {
    const inputJson = this.pendingToolInputs.get(index);
    const raw = this.openBlocks.get(index)?.inputJson;
    return inputJson !== undefined && raw !== undefined
      ? inputJson.slice(raw.length)
      : undefined;
  }

  // 【補足】停止理由が確定した後に、保留中のツールブロックを処理する:
  // - max_tokens: 保留を解除するだけ（ブロックは openBlocks に残り、getResult で放棄扱いになる）
  // - tool_use: 括弧補完済みの JSON で完成させる（正常にツール呼び出しで止まったので補完を信頼する）
  // - その他（end_turn 等）: 補完前の生の JSON で完成させる（解析に失敗すれば inputJson として残る）
  private flushPendingToolInputs(): ModelCompleteEvent[] {
    const completions: ModelCompleteEvent[] = [];
    if (this.stopReason !== undefined) {
      for (const [index, inputJson] of this.pendingToolInputs) {
        if (this.stopReason === 'max_tokens') {
          // Keep the partial block for diagnostics, but never authorize it as
          // an executable tool call after an output-limit cut.
          // （訳）診断のために部分ブロックは残すが、出力上限で切られた後は決して実行可能なツール呼び出しとして許可しない。
          this.pendingToolInputs.delete(index);
          continue;
        }
        const buffer = this.openBlocks.get(index)!;
        const block = this.assemble(
          this.stopReason === 'tool_use' ? { ...buffer, inputJson } : buffer,
        );
        completions.push(this.closeBlock(index, block));
      }
    }
    return completions;
  }

  // 【補足】ブロックを完成扱いにして各状態から取り除き、content_block_complete イベントを作る。
  // イベントにはコピー（structuredClone）を渡し、受け取った側が書き換えても内部状態に影響しないようにする。
  private closeBlock(
    index: number,
    block: ModelContentBlock,
  ): ModelCompleteEvent {
    this.blocks[index] = block;
    this.openBlocks.delete(index);
    this.pendingToolInputs.delete(index);
    return {
      type: 'content_block_complete',
      index,
      block: structuredClone(block),
    };
  }

  /** 仅投影已收到的内容，不解析未闭合工具参数，也不产生完成事件。 （受信済みの内容を写し取るだけ。閉じていないツール引数は解析せず、完了イベントも生まない） */
  private assemblePartial(b: BlockBuffer): ModelPartialBlock {
    switch (b.kind) {
      case 'text':
        return { type: 'text', text: b.text ?? '' };
      case 'thinking':
        return {
          type: 'thinking',
          thinking: b.thinking ?? '',
          ...(b.signature !== undefined ? { signature: b.signature } : {}),
          ...(b.reasoning !== undefined ? { reasoning: b.reasoning } : {}),
        };
      case 'redacted_thinking':
        return {
          type: 'redacted_thinking',
          data: b.data ?? '',
          ...(b.reasoning !== undefined ? { reasoning: b.reasoning } : {}),
        };
      case 'tool_use':
        return {
          type: 'tool_use',
          id: b.id ?? '',
          name: b.name ?? '',
          ...(b.inputJson !== undefined ? { inputJson: b.inputJson } : {}),
          ...(b.thoughtSignature !== undefined
            ? { thoughtSignature: b.thoughtSignature }
            : {}),
        };
      default:
        throw new Error(`Unknown content block kind: ${String(b.kind)}`);
    }
  }

  /** 仅在关块时解析工具参数，未闭合缓冲不转换为完整块。 （ツール引数はブロックを閉じるときだけ解析する。閉じていないバッファを完成ブロックに変換しない） */
  // 【補足】ツール引数の JSON がオブジェクトとして解析できれば input に入れる。解析失敗やオブジェクト以外
  // （配列・数値など）の場合は input を空オブジェクトにし、元の文字列を inputJson に残す（後段でエラー報告に使える）。
  // `...(cond ? { x } : {})` は「条件が真のときだけプロパティを追加する」TypeScript/JS の定番の書き方。
  private assemble(b: BlockBuffer): ModelContentBlock {
    switch (b.kind) {
      case 'text':
        return { type: 'text', text: b.text ?? '' };
      case 'thinking':
        return {
          type: 'thinking',
          thinking: b.thinking ?? '',
          ...(b.signature !== undefined ? { signature: b.signature } : {}),
          ...(b.reasoning !== undefined ? { reasoning: b.reasoning } : {}),
        };
      case 'redacted_thinking':
        return {
          type: 'redacted_thinking',
          data: b.data ?? '',
          ...(b.reasoning !== undefined ? { reasoning: b.reasoning } : {}),
        };
      case 'tool_use': {
        let input: Record<string, unknown> = {};
        let inputJson: string | undefined;
        if (b.inputJson !== undefined && b.inputJson.trim() !== '') {
          try {
            const parsed: unknown = JSON.parse(b.inputJson);
            if (isRecord(parsed)) {
              input = parsed;
            } else {
              inputJson = b.inputJson;
            }
          } catch {
            inputJson = b.inputJson;
          }
        }
        return {
          type: 'tool_use',
          id: b.id ?? '',
          name: b.name ?? '',
          input,
          ...(inputJson !== undefined ? { inputJson } : {}),
          ...(b.thoughtSignature !== undefined
            ? { thoughtSignature: b.thoughtSignature }
            : {}),
        };
      }
      default:
        throw new Error(`Unknown content block kind: ${String(b.kind)}`);
    }
  }
}

/** 只追加容器闭合符；字符串、字段值和已有正文必须保持完整。 */
// （上の中国語 JSDoc の訳）コンテナ（オブジェクト/配列）の閉じ括弧だけを付け足す。文字列・フィールド値・既存の本文は完全でなければならない。
// 【補足】途中で切れたかもしれないツール引数 JSON を、閉じ括弧の補完だけで正しいオブジェクトにできるか試す関数。
// 手順:
// 1. 1 文字ずつ走査し、文字列リテラル内（エスケープ `\"` を考慮）は無視する
// 2. `{` / `[` を見たら対応する閉じ括弧をスタックに積み、`}` / `]` で取り出す（不一致なら不正 JSON として undefined）
// 3. 文字列の途中で終わっている、または補う括弧が無い（既に閉じている）なら undefined
// 4. 残った閉じ括弧を逆順に付け足し、JSON.parse してオブジェクトになれば補完後の文字列を返す
// 例: `{"path":"a.txt","lines":[1,2` → `{"path":"a.txt","lines":[1,2]}`
//     `{"path":"a.tx`（文字列途中）→ undefined、`{"a":`（値が欠落）→ parse 失敗で undefined
// 戻り値が undefined でない＝「途中で切れていた可能性がある」ので、呼び出し側は停止理由の確定まで保留する。
function closeToolInputContainers(raw: string): string | undefined {
  const closers: string[] = [];
  let inString = false;
  let escaped = false;
  for (const char of raw) {
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') closers.push('}');
    else if (char === '[') closers.push(']');
    else if (char === '}' || char === ']') {
      if (closers.pop() !== char) return undefined;
    }
  }
  if (inString || closers.length === 0) return undefined;
  const candidate = raw + closers.reverse().join('');
  try {
    if (isRecord(JSON.parse(candidate))) return candidate;
  } catch {
    // 缺少字段值、分隔符等内容时，保留原始解析失败证据。
    // （訳）フィールド値や区切り文字などが欠けている場合は、元の解析失敗の証拠（生の文字列）を残す。
  }
  return undefined;
}
