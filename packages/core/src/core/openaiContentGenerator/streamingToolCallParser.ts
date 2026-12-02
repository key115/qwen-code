/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { safeJsonParse } from '../../utils/safeJsonParse.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { parseToolCallArguments } from '../tool-call-arguments.js';

const debugLogger = createDebugLogger('STREAMING_TOOL_CALL_PARSER');

// 【補足】このファイルの役割: OpenAI 互換 API のストリーミング応答で、ツール呼び出し（Tool Calling）の
// `delta.tool_calls[]` が細切れに届くのを組み立て直すパーサ。
// 各チャンクは { index, id?, function: { name?, arguments?（JSON 文字列の断片） } } の形で届くが、
// プロバイダーによって id や name が欠けたり、index が衝突・再利用されたりするため、それらを吸収する。
// 主な呼び出し元: core/openaiContentGenerator/converter.ts（チャンク変換で addChunk、終了時に
// getCompletedToolCalls / hasIncompleteToolCalls）。インスタンスは pipeline.ts でストリームごとに
// 生成され、RequestContext.toolCallParser に保持される。

/**
 * Type definition for the result of parsing a JSON chunk in tool calls
 *
 * 日本語
 * ツール呼び出しの JSON チャンクを解析した結果の型定義。
 */
export interface ToolCallParseResult {
  /** Parser index that received this chunk after collision remapping. （衝突による付け替え後に、このチャンクを受け取ったパーサ内のインデックス） */
  actualIndex?: number;
  /** Whether the JSON parsing is complete （JSON の解析が完了したか） */
  complete: boolean;
  /** The parsed JSON value (only present when complete is true) （解析済みの JSON 値。complete が true のときのみ存在） */
  value?: Record<string, unknown>;
  /** Error information if parsing failed （解析に失敗した場合のエラー情報） */
  error?: Error;
  /** Whether the JSON was repaired (e.g., auto-closed unclosed strings) （JSON を修復したか。例: 閉じていない文字列を自動で閉じた） */
  repaired?: boolean;
}

/**
 * StreamingToolCallParser - Handles streaming tool call objects with inconsistent chunk formats
 *
 * Problems this parser addresses:
 * - Tool calls arrive with varying chunk shapes (empty strings, partial JSON, complete objects)
 * - Tool calls may lack IDs, names, or have inconsistent indices
 * - Multiple tool calls can be processed simultaneously with interleaved chunks
 * - Index collisions occur when the same index is reused for different tool calls
 * - JSON arguments are fragmented across multiple chunks and need reconstruction
 *
 * 日本語
 * StreamingToolCallParser - チャンク形式が一定しないストリーミングのツール呼び出しオブジェクトを扱う。
 *
 * このパーサが対処する問題:
 * - ツール呼び出しのチャンク形状がまちまち（空文字列、部分的な JSON、完全なオブジェクト）
 * - ID や名前が欠けていたり、インデックスが一貫しなかったりする
 * - 複数のツール呼び出しが、チャンクを交互にしながら同時に処理されうる
 * - 同じインデックスが別のツール呼び出しに再利用され、インデックスの衝突が起こる
 * - JSON 引数が複数チャンクに分割されており、再構築が必要
 * 【補足】状態はすべて「インデックス → 値」の Map で、ツール呼び出しごとに独立して管理される
 * （Java の HashMap<Integer, ...> と同様）。
 */
export class StreamingToolCallParser {
  /** Accumulated buffer containing all received chunks for each tool call index （ツール呼び出しインデックスごとに、受信したチャンクを全部連結したバッファ） */
  private buffers: Map<number, string> = new Map();
  /** Current nesting depth in JSON structure for each tool call index （インデックスごとの、JSON 構造の現在のネスト深さ） */
  private depths: Map<number, number> = new Map();
  /** Whether we're currently inside a string literal for each tool call index （インデックスごとに、現在文字列リテラルの内側にいるか） */
  private inStrings: Map<number, boolean> = new Map();
  /** Whether the next character should be treated as escaped for each tool call index （インデックスごとに、次の文字をエスケープ済みとして扱うべきか） */
  private escapes: Map<number, boolean> = new Map();
  /** Metadata for each tool call index （インデックスごとのメタデータ） */
  private toolCallMeta: Map<
    number,
    { id?: string; name?: string; thoughtSignature?: string }
  > = new Map();
  // 【補足】id や引数はあるのに名前（関数名）がまだ無いインデックスの集合。
  // hasNamelessToolCall() で参照され、名前の無いツール呼び出しを不正として扱う判断に使われる。
  private namelessToolCallIndices = new Set<number>();
  /** Map from tool call ID to actual index used for storage （ツール呼び出し ID から、保存に使う実際のインデックスへの対応表） */
  private idToIndexMap: Map<string, number> = new Map();
  /**
   * Maps a provider index to the actual slot it was remapped to on collision.
   * Two readers consume it: an id that arrives after its name/args adopts the
   * slot, and later id-less continuation chunks at the same provider index are
   * routed to it.
   *
   * 日本語
   * 衝突時に、プロバイダーのインデックスを付け替え先の実スロットへ対応付ける。読み手は 2 つ:
   * 名前・引数の後に届いた id がそのスロットを引き継ぐ場合と、同じプロバイダーインデックスで
   * 後から届く id 無しの継続チャンクをそこへ振り分ける場合。
   */
  private pendingIndexRemaps: Map<number, number> = new Map();
  /** Counter for generating new indices when collisions occur （衝突時に新しいインデックスを生成するためのカウンター） */
  private nextAvailableIndex: number = 0;
  // 【注意: 実装との差異】addChunk() の id 衝突時の退避先は「0 から空きを線形探索」で決めており、
  // このカウンターは使っていない。実際に使うのは findMostRecentIncompleteIndex() のフォールバック
  // （findNextAvailableIndex()）のみ。
  // 【補足】同じスロットに別の名前・不完全なまま別 id が来るなど、ツール呼び出しの同一性が
  // 矛盾した場合に立つフラグ。converter.ts が不正なツール呼び出しとして扱う判断に使う。
  private conflictingToolCallIdentity = false;
  // 【補足】負数や非整数など不正なインデックスを受け取った場合に立つフラグ。
  private invalidToolCallIndex = false;

  /**
   * Processes a new chunk of tool call data and attempts to parse complete JSON objects
   *
   * Handles the core problems of streaming tool call parsing:
   * - Resolves index collisions when the same index is reused for different tool calls
   * - Routes chunks without IDs to the correct incomplete tool call
   * - Tracks JSON parsing state (depth, string boundaries, escapes) per tool call
   * - Attempts parsing only when JSON structure is complete (depth = 0)
   * - Repairs common issues like unclosed strings
   *
   * 日本語
   * ツール呼び出しデータの新しいチャンクを処理し、完全な JSON オブジェクトの解析を試みる。
   *
   * ストリーミングのツール呼び出し解析の中核的な問題を扱う:
   * - 同じインデックスが別のツール呼び出しに再利用されたときのインデックス衝突を解決する
   * - ID の無いチャンクを、正しい未完了のツール呼び出しへ振り分ける
   * - ツール呼び出しごとに JSON 解析状態（深さ、文字列境界、エスケープ）を追跡する
   * - JSON 構造が完結した（depth = 0）ときだけ解析を試みる
   * - 閉じていない文字列などのよくある問題を修復する
   *
   * 【補足】処理の流れ:
   *   1. 不正なインデックスや中身の無いチャンクを早期に弾く。
   *   2. id・名前・既存状態から、このチャンクを格納する実インデックス（actualIndex）を決める
   *      （id ありなら衝突検出、id 無しなら継続チャンクとして既存スロットへ振り分け）。
   *   3. 引数の無い「id/名前だけ」のデルタならメタデータだけ更新して返す。
   *   4. 既に完了した id の再送（replay）チャンクは無視する。
   *   5. バッファに連結し、1 文字ずつ深さ・文字列内外・エスケープを更新する。
   *   6. depth が 0 に戻ったら JSON.parse を試み、失敗時は閉じ引用符を補って修復を試みる。
   *
   * @param index - Tool call index from streaming response (may collide with existing calls)
   *   （ストリーミング応答のツール呼び出しインデックス。既存の呼び出しと衝突しうる）
   * @param chunk - String chunk that may be empty, partial JSON, or complete data
   *   （空・部分的な JSON・完全なデータのいずれかでありうる文字列チャンク）
   * @param id - Optional tool call ID for collision detection and chunk routing
   *   （衝突検出とチャンク振り分けに使う任意のツール呼び出し ID）
   * @param name - Optional function name stored as metadata（メタデータとして保存する任意の関数名）
   * @param thoughtSignature - Optional opaque Gemini thought signature（任意の、中身を解釈しない Gemini の思考署名）
   * @returns ToolCallParseResult with completion status, parsed value, and repair info
   *   （完了状態・解析値・修復情報を持つ ToolCallParseResult）
   */
  addChunk(
    index: number,
    chunk: string,
    id?: string,
    name?: string,
    thoughtSignature?: string,
  ): ToolCallParseResult {
    // 【補足】空白だけの名前は「名前なし」とみなす（`||` で空文字列を undefined に変換）。
    const validName = name?.trim() || undefined;
    // 【補足】思考署名だけを運ぶデルタ（id・名前・引数なし）。既存スロットに署名を付けるだけで、
    // 新しいツール呼び出しへの振り分け判定には使わない。
    const isSignatureOnlyDelta =
      thoughtSignature !== undefined && !id && !validName && chunk.length === 0;
    if (!Number.isSafeInteger(index) || index < 0) {
      this.conflictingToolCallIdentity = true;
      this.invalidToolCallIndex = true;
      return {
        complete: false,
        error: new Error(`Invalid tool call index: ${index}`),
      };
    }
    // 【補足】id も名前も署名も無く、引数も空白だけのチャンク。このインデックスにまだバッファが無いか、
    // JSON の外側（depth 0 かつ文字列外）にいるなら何もせずに返す。JSON の途中なら空白も引数の一部として下で連結する。
    if (!id && !validName && !chunk.trim() && thoughtSignature === undefined) {
      const depth = this.depths.get(index) ?? 0;
      const inString = this.inStrings.get(index) ?? false;
      if (!this.buffers.has(index) || (depth === 0 && !inString)) {
        return { complete: false };
      }
    }

    let actualIndex = index;
    const isKnownId = Boolean(id && this.idToIndexMap.has(id));
    const existingName = this.toolCallMeta.get(index)?.name;
    // 【補足】名前だけを運ぶデルタ（引数なし、既存の名前と矛盾しない）。継続チャンクの振り分けを行わない。
    const isNameOnlyDelta = Boolean(
      validName &&
        chunk.length === 0 &&
        (!existingName || existingName === validName),
    );

    // Handle tool call ID mapping for collision detection
    // 衝突検出のため、ツール呼び出し ID の対応付けを処理する
    if (id) {
      // This is the start of a new tool call with an ID
      // ID 付きの新しいツール呼び出しの開始
      if (this.idToIndexMap.has(id)) {
        // We've seen this ID before, use the existing mapped index
        // 以前に見た ID なので、既に対応付けたインデックスを使う
        actualIndex = this.idToIndexMap.get(id)!;
      } else if (
        this.pendingIndexRemaps.has(index) &&
        !this.toolCallMeta.get(this.pendingIndexRemaps.get(index)!)?.id
      ) {
        // Some providers stream name or arguments before the stable ID. Only
        // adopt the remapped slot while it has not yet been claimed by an id:
        // once it has one, the remap only exists to route later id-less
        // continuation chunks, so a brand-new id must not hijack that slot.
        // The remap is deliberately left in place — the re-registration on the
        // common path below keeps `index -> actualIndex` alive so subsequent
        // id-less continuation chunks at this provider index still resolve here.
        //
        // 日本語
        // 一部のプロバイダーは、安定した ID より先に名前や引数をストリームする。付け替え先スロットを
        // 引き継ぐのは、そのスロットがまだ id で占有されていない間だけ。一度 id を持てば、付け替えは
        // 後続の id 無し継続チャンクを振り分けるためだけに存在するので、全く新しい id がそのスロットを
        // 乗っ取ってはならない。付け替え情報は意図的に残す — 下の共通パスで再登録することで
        // `index -> actualIndex` を維持し、このプロバイダーインデックスで後から届く id 無しの継続
        // チャンクが引き続きここへ解決されるようにする。
        actualIndex = this.pendingIndexRemaps.get(index)!;
        this.idToIndexMap.set(id, actualIndex);
      } else {
        // New tool call ID
        // Check if the requested index is already occupied by a different complete tool call
        // 新しいツール呼び出し ID。
        // 要求されたインデックスが、別の完了済みツール呼び出しで既に占有されていないか確認する。
        // 【補足】既存スロットが別の id を持ち、かつ完了済みなら、空いている最小のインデックスへ逃がす
        // （既存側に名前が無ければ同一性の矛盾フラグも立てる）。既存側が未完了なのに別 id が来た場合は、
        // 付け替えずに同一性の矛盾としてフラグを立てる。
        if (this.buffers.has(index)) {
          const existingBuffer = this.buffers.get(index)!;
          const existingDepth = this.depths.get(index)!;
          const existingMeta = this.toolCallMeta.get(index);

          if (existingMeta?.id && existingMeta.id !== id) {
            let existingComplete = existingDepth === 0;
            if (existingComplete && existingBuffer.trim()) {
              try {
                JSON.parse(existingBuffer);
              } catch {
                existingComplete = false;
              }
            }
            if (existingComplete) {
              actualIndex = 0;
              while (this.buffers.has(actualIndex)) actualIndex += 1;
              if (!existingMeta.name) {
                this.conflictingToolCallIdentity = true;
              }
            } else {
              this.conflictingToolCallIdentity = true;
            }
          }
        }

        // Map this ID to the actual index we're using
        // この ID を、実際に使うインデックスに対応付ける
        this.idToIndexMap.set(id, actualIndex);
      }
    } else if (!isNameOnlyDelta) {
      // No ID provided - this is a continuation chunk
      // Try to find which tool call this belongs to based on the index
      // Look for an existing tool call at this index that's not complete
      // ID が無い — 継続チャンクである。
      // インデックスをもとに、どのツール呼び出しに属するかを探す。
      // このインデックスで未完了の既存ツール呼び出しを探す。
      if (this.pendingIndexRemaps.has(index)) {
        // Keep later argument chunks on the remapped slot until the ID arrives.
        // ID が届くまで、後続の引数チャンクを付け替え先スロットに留める。
        actualIndex = this.pendingIndexRemaps.get(index)!;
        const existingBuffer = this.buffers.get(actualIndex)!;
        const existingDepth = this.depths.get(actualIndex)!;
        if (
          !isSignatureOnlyDelta &&
          existingDepth === 0 &&
          existingBuffer.trim()
        ) {
          try {
            JSON.parse(existingBuffer);
            actualIndex = this.findMostRecentIncompleteIndex();
          } catch {
            // The remapped buffer is still incomplete; append below.
            // 付け替え先バッファはまだ未完了なので、下で連結する。
          }
        }
      } else if (this.buffers.has(index)) {
        const existingBuffer = this.buffers.get(index)!;
        const existingDepth = this.depths.get(index)!;

        // If there's an incomplete tool call at this index, continue with it
        // このインデックスに未完了のツール呼び出しがあれば、それに続ける
        if (
          existingDepth > 0 ||
          !existingBuffer.trim() ||
          isSignatureOnlyDelta
        ) {
          actualIndex = index;
        } else {
          // Check if the buffer at this index is complete
          // このインデックスのバッファが完了しているか確認する
          try {
            JSON.parse(existingBuffer);
            // Buffer is complete, this chunk might belong to a different tool call
            // Find the most recent incomplete tool call
            // バッファは完了済みなので、このチャンクは別のツール呼び出しのものかもしれない。
            // 最も新しい未完了のツール呼び出しを探す。
            actualIndex = this.findMostRecentIncompleteIndex();
          } catch {
            // Buffer is incomplete, continue with this index
            // バッファは未完了なので、このインデックスで続ける
            actualIndex = index;
          }
        }
      }
    }

    // Initialize state for the actual index if not exists
    // 実インデックスの状態がまだ無ければ初期化する
    if (!this.buffers.has(actualIndex)) {
      this.buffers.set(actualIndex, '');
      this.depths.set(actualIndex, 0);
      this.inStrings.set(actualIndex, false);
      this.escapes.set(actualIndex, false);
      this.toolCallMeta.set(actualIndex, {});
    }

    const currentBuffer = this.buffers.get(actualIndex)!;
    const currentDepth = this.depths.get(actualIndex)!;
    const meta = this.toolCallMeta.get(actualIndex)!;
    if (thoughtSignature !== undefined) {
      meta.thoughtSignature = thoughtSignature;
    }
    // 【補足】引数の無い「id / 名前だけ」のデルタ: メタデータだけ更新して、解析は行わずに返す。
    if (chunk.length === 0 && (id || validName)) {
      if (id) meta.id = id;
      if (validName && !meta.name) meta.name = validName;
      if (!meta.name && meta.id) {
        this.namelessToolCallIndices.add(actualIndex);
      } else {
        this.namelessToolCallIndices.delete(actualIndex);
      }
      if (actualIndex !== index) {
        this.pendingIndexRemaps.set(index, actualIndex);
      }
      return { actualIndex, complete: false };
    }

    // 【補足】既知の id で、そのスロットの JSON が既に完結しているなら、プロバイダーによる再送
    // （replay）チャンクとみなして無視する（同じ引数が二重に連結されるのを防ぐ）。
    if (isKnownId && currentDepth === 0) {
      if (currentBuffer.trim()) {
        try {
          JSON.parse(currentBuffer);
          debugLogger.debug(
            `Ignoring replay chunk for completed toolCall id=${id}`,
          );
          return { actualIndex, complete: false };
        } catch {
          // Not complete yet; append the incoming chunk below.
          // まだ完了していないので、届いたチャンクを下で連結する。
        }
      }
    }

    // Update metadata
    // メタデータを更新する
    // 【補足】id が変わっていない（同じ id、または id 無しの継続チャンク）のに既存の名前と異なる名前が
    // 届いた場合は、同一性の矛盾としてフラグを立て、元の名前を保持する。
    const identityChanged = Boolean(id && meta.id && meta.id !== id);
    if (id) meta.id = id;
    if (validName) {
      if (!identityChanged && meta.name && meta.name !== validName) {
        this.conflictingToolCallIdentity = true;
      } else {
        meta.name = validName;
      }
    }
    if (actualIndex !== index) {
      this.pendingIndexRemaps.set(index, actualIndex);
    }

    // Get current state for the actual index
    // 実インデックスの現在の状態を取得する
    // 【補足】末尾の `!` は非 null アサーション（「undefined ではない」とコンパイラに伝える。実行時の検査はない）。
    const currentInString = this.inStrings.get(actualIndex)!;
    const currentEscape = this.escapes.get(actualIndex)!;

    // Add chunk to buffer
    // チャンクをバッファに追加する
    const newBuffer = currentBuffer + chunk;
    this.buffers.set(actualIndex, newBuffer);
    if (!meta.name && (meta.id || /\S/.test(newBuffer))) {
      this.namelessToolCallIndices.add(actualIndex);
    } else {
      this.namelessToolCallIndices.delete(actualIndex);
    }

    // Track JSON structure depth - only count brackets/braces outside of strings
    // JSON 構造の深さを追跡する — 文字列の外にある括弧（{ [ } ]）だけを数える
    // 【補足】例: `{"a": "x}"}` では文字列内の `}` は数えないので、最後の `}` で depth が 0 に戻る。
    let depth = currentDepth;
    let inString = currentInString;
    let escape = currentEscape;

    for (const char of chunk) {
      if (!inString) {
        if (char === '{' || char === '[') depth++;
        else if (char === '}' || char === ']') depth--;
      }

      // Track string boundaries - toggle inString state on unescaped quotes
      // 文字列の境界を追跡する — エスケープされていない引用符で inString を反転する
      if (char === '"' && !escape) {
        inString = !inString;
      }
      // Track escape sequences - backslash followed by any character is escaped
      // エスケープシーケンスを追跡する — バックスラッシュの直後の文字はエスケープされる
      // 【補足】`\\\\` のように連続したバックスラッシュは 2 文字目でエスケープが解除される（`&& !escape`）。
      escape = char === '\\' && !escape;
    }

    // Update state
    // 状態を更新する（次のチャンクに引き継ぐ）
    this.depths.set(actualIndex, depth);
    this.inStrings.set(actualIndex, inString);
    this.escapes.set(actualIndex, escape);

    // Attempt parse when we're back at root level (depth 0) and have data
    // ルートレベル（depth 0）に戻り、データがあるときに解析を試みる
    if (depth === 0 && newBuffer.trim().length > 0) {
      try {
        // Standard JSON parsing attempt
        // 通常の JSON 解析を試みる
        const parsed = JSON.parse(newBuffer);
        return { actualIndex, complete: true, value: parsed };
      } catch (e) {
        // Intelligent repair: try auto-closing unclosed strings
        // 賢い修復: 閉じていない文字列を自動で閉じて試す
        if (inString) {
          try {
            const repaired = JSON.parse(newBuffer + '"');
            return {
              actualIndex,
              complete: true,
              value: repaired,
              repaired: true,
            };
          } catch {
            // If repair fails, fall through to error case
            // 修復にも失敗した場合は、下のエラーケースへ進む
          }
        }
        return {
          actualIndex,
          complete: false,
          error: e instanceof Error ? e : new Error(String(e)),
        };
      }
    }

    // JSON structure is incomplete, continue accumulating chunks
    // JSON 構造が未完了なので、チャンクの蓄積を続ける
    return { actualIndex, complete: false };
  }

  /**
   * Gets the current tool call metadata for a specific index
   *
   * 日本語
   * 指定したインデックスの現在のツール呼び出しメタデータを取得する。
   *
   * @param index - The tool call index（ツール呼び出しインデックス）
   * @returns Object containing id and name if available（取得できれば id と name を含むオブジェクト）
   */
  getToolCallMeta(index: number): {
    id?: string;
    name?: string;
    thoughtSignature?: string;
  } {
    return this.toolCallMeta.get(index) || {};
  }

  // 【補足】以下 4 つは converter.ts がストリーム終了時などに参照する異常検出用の問い合わせ。
  // - hasNamelessToolCall: 名前の無いツール呼び出しがあるか
  // - hasConflictingToolCallIdentity: id / 名前の矛盾があったか
  // - hasInvalidToolCallIndex: 不正なインデックスを受け取ったか
  // - hasInvalidToolCallArguments: 名前付きツール呼び出しの引数がオブジェクトとして解析できないか
  //   （tool-call-arguments.ts の parseToolCallArguments を使用）
  hasNamelessToolCall(): boolean {
    return this.namelessToolCallIndices.size > 0;
  }

  hasConflictingToolCallIdentity(): boolean {
    return this.conflictingToolCallIdentity;
  }

  hasInvalidToolCallIndex(): boolean {
    return this.invalidToolCallIndex;
  }

  hasInvalidToolCallArguments(): boolean {
    for (const [index, buffer] of this.buffers.entries()) {
      if (!this.toolCallMeta.get(index)?.name || buffer.length === 0) continue;
      if (!parseToolCallArguments(buffer).ok) return true;
    }
    return false;
  }

  /**
   * Gets all completed tool calls that are ready to be emitted
   *
   * Attempts to parse accumulated buffers using multiple strategies:
   * 1. Standard JSON.parse()
   * 2. Auto-close unclosed strings and retry
   * 3. Fallback to safeJsonParse for malformed data
   *
   * Only returns tool calls with name metadata. An empty buffer yields
   * empty arguments ({}), matching the non-streaming path for no-argument
   * tools. Should be called when streaming is complete (finish_reason is
   * present).
   *
   * 日本語
   * 出力できる状態になった、完了済みのツール呼び出しをすべて取得する。
   *
   * 蓄積したバッファを、複数の戦略で解析しようとする:
   * 1. 通常の JSON.parse()
   * 2. 閉じていない文字列を自動で閉じて再試行
   * 3. 壊れたデータには safeJsonParse でフォールバック
   *
   * 名前メタデータを持つツール呼び出しだけを返す。空のバッファは空の引数（{}）になり、
   * 引数なしツールに対する非ストリーミング経路と一致する。ストリーミングが完了した
   * （finish_reason が存在する）ときに呼ぶこと。
   * 【補足】同じ id が複数スロットに現れた場合は最初の 1 件だけを返す（emittedIds で重複排除）。
   *
   * @returns Array of completed tool calls with their metadata and parsed arguments
   *   （メタデータと解析済み引数を持つ、完了済みツール呼び出しの配列）
   */
  getCompletedToolCalls(): Array<{
    id?: string;
    name?: string;
    args: Record<string, unknown>;
    index: number;
    thoughtSignature?: string;
  }> {
    const completed: Array<{
      id?: string;
      name?: string;
      args: Record<string, unknown>;
      index: number;
      thoughtSignature?: string;
    }> = [];
    const emittedIds = new Set<string>();

    for (const [index, buffer] of this.buffers.entries()) {
      const meta = this.toolCallMeta.get(index);
      if (meta?.name) {
        if (meta.id) {
          if (emittedIds.has(meta.id)) {
            continue;
          }
          emittedIds.add(meta.id);
        }

        let args: Record<string, unknown> = {};

        // An empty buffer is a legal end state: for no-argument tools some
        // providers stream `arguments: ""` (or omit the field entirely) and
        // never send an argument fragment. Keep args as {} to match the
        // non-streaming path in converter.ts.
        // 空のバッファは正当な終了状態: 引数なしツールに対して、一部のプロバイダーは
        // `arguments: ""` をストリームする（またはフィールド自体を省略する）だけで、引数の断片を
        // 一度も送らない。converter.ts の非ストリーミング経路に合わせて args は {} のままにする。
        if (buffer.trim()) {
          // Try to parse the final buffer
          // 最終的なバッファの解析を試みる
          try {
            args = JSON.parse(buffer);
          } catch {
            // Try with repair (auto-close strings)
            // 修復（文字列を自動で閉じる）して試す
            const inString = this.inStrings.get(index);
            if (inString) {
              try {
                args = JSON.parse(buffer + '"');
              } catch {
                // If all parsing fails, use safeJsonParse as fallback
                // すべての解析に失敗したら、フォールバックとして safeJsonParse を使う
                args = safeJsonParse(buffer, {});
              }
            } else {
              args = safeJsonParse(buffer, {});
            }
          }
          // Tool arguments are always JSON objects; a corrupted buffer can
          // parse or repair to a non-object value (e.g. a bare string), so
          // collapse anything else to {}.
          // ツール引数は常に JSON オブジェクトである。壊れたバッファは解析・修復の結果オブジェクト
          // 以外の値（例: 素の文字列）になりうるので、それ以外はすべて {} に潰す。
          if (
            typeof args !== 'object' ||
            args === null ||
            Array.isArray(args)
          ) {
            debugLogger.debug(
              `Collapsing non-object arguments for tool call ${meta.name} (id=${meta.id}) at index ${index}; buffer likely polluted by a misrouted fragment`,
            );
            args = {};
          }
        } else {
          debugLogger.debug(
            `Emitting no-argument tool call ${meta.name} (id=${meta.id}) at index ${index} with empty buffer`,
          );
        }

        // 【補足】`...(条件 ? { key } : {})` は、条件を満たすときだけプロパティを追加するスプレッド構文の定石。
        completed.push({
          id: meta.id,
          name: meta.name,
          args,
          index,
          ...(meta.thoughtSignature !== undefined
            ? { thoughtSignature: meta.thoughtSignature }
            : {}),
        });
      }
    }

    return completed;
  }

  /**
   * Finds the next available index for a new tool call
   *
   * Scans indices starting from nextAvailableIndex to find one that's safe to use.
   * Reuses indices never claimed by a named tool call or with incomplete
   * parsing states. Skips indices with complete tool call data — including
   * no-argument calls with empty buffers — to prevent overwriting.
   *
   * 日本語
   * 新しいツール呼び出しに使える次のインデックスを探す。
   *
   * nextAvailableIndex から順にインデックスを走査し、安全に使えるものを探す。名前付きツール
   * 呼び出しに一度も使われていないインデックスや、解析状態が未完了のインデックスは再利用する。
   * 完了したツール呼び出しデータを持つインデックス（空バッファの引数なし呼び出しを含む）は、
   * 上書きを防ぐために飛ばす。
   *
   * @returns The next available index safe for storing a new tool call
   *   （新しいツール呼び出しを安全に格納できる次のインデックス）
   */
  private findNextAvailableIndex(): number {
    while (this.buffers.has(this.nextAvailableIndex)) {
      // Check if this index has a complete tool call
      // このインデックスに完了したツール呼び出しがあるか確認する
      const buffer = this.buffers.get(this.nextAvailableIndex)!;
      const depth = this.depths.get(this.nextAvailableIndex)!;
      const meta = this.toolCallMeta.get(this.nextAvailableIndex);

      // If the slot was never claimed by a named call or is incomplete
      // (depth > 0), this index is available. An empty buffer alone does
      // not mean available: with name metadata it is a complete
      // no-argument call.
      // スロットが名前付き呼び出しに一度も使われていないか、未完了（depth > 0）なら、
      // このインデックスは利用可能。空バッファというだけでは利用可能とはみなさない:
      // 名前メタデータがあれば、それは完了した引数なし呼び出しである。
      if (!meta?.name || depth > 0 || !meta?.id) {
        return this.nextAvailableIndex;
      }

      // A non-empty buffer must parse as complete JSON for the slot to be
      // occupied; an empty buffer is already complete (no-argument call)
      // 空でないバッファは、完全な JSON として解析できて初めて「占有」とみなす。
      // 空バッファは既に完了している（引数なし呼び出し）。
      if (buffer.trim()) {
        try {
          JSON.parse(buffer);
        } catch {
          // If parsing fails, this index is available for reuse
          // 解析に失敗するなら、このインデックスは再利用できる
          return this.nextAvailableIndex;
        }
      }

      this.nextAvailableIndex++;
    }
    return this.nextAvailableIndex++;
  }

  /**
   * Finds the most recent incomplete tool call index
   *
   * Used when continuation chunks arrive without IDs. Scans existing tool calls
   * to find the highest index with incomplete parsing state (depth > 0, empty
   * buffer with no name metadata yet, or unparseable JSON). Falls back to
   * creating a new index if none found.
   *
   * 日本語
   * 最も新しい未完了のツール呼び出しインデックスを探す。
   *
   * ID 無しの継続チャンクが届いたときに使う。既存のツール呼び出しを走査し、解析状態が未完了
   * （depth > 0、名前メタデータがまだ無い空バッファ、または解析できない JSON）のうち最大の
   * インデックスを探す。見つからなければ新しいインデックスの作成にフォールバックする。
   *
   * @returns The index of the most recent incomplete tool call, or a new available index
   *   （最も新しい未完了ツール呼び出しのインデックス、または新しく使えるインデックス）
   */
  private findMostRecentIncompleteIndex(): number {
    // Look for the highest index that has an incomplete tool call
    // 未完了のツール呼び出しを持つ最大のインデックスを探す
    let maxIndex = -1;
    for (const [index, buffer] of this.buffers.entries()) {
      const depth = this.depths.get(index)!;
      const meta = this.toolCallMeta.get(index);

      // Check if this tool call is incomplete. An empty buffer counts only
      // while no name has arrived: with name metadata it is a complete
      // no-argument call, and stray chunks must not be appended to it
      // このツール呼び出しが未完了か確認する。空バッファを未完了とみなすのは名前がまだ届いていない
      // 間だけ: 名前メタデータがあれば完了した引数なし呼び出しであり、迷子のチャンクを連結してはならない。
      if (meta?.id && (depth > 0 || (!buffer.trim() && !meta?.name))) {
        maxIndex = Math.max(maxIndex, index);
      } else if (buffer.trim()) {
        // Check if buffer is parseable (complete)
        // バッファが解析可能（完了）か確認する
        try {
          JSON.parse(buffer);
          // Buffer is complete, skip this index
          // バッファは完了しているので、このインデックスは飛ばす
        } catch {
          // Buffer is incomplete, this could be our target
          // バッファは未完了なので、これが対象かもしれない
          maxIndex = Math.max(maxIndex, index);
        }
      }
    }

    return maxIndex >= 0 ? maxIndex : this.findNextAvailableIndex();
  }

  /**
   * Resets the parser state for a specific tool call index
   *
   * 日本語
   * 指定したツール呼び出しインデックスのパーサ状態をリセットする。
   * 【補足】そのインデックスに関係する付け替え情報（pendingIndexRemaps）も削除する。
   *
   * @param index - The tool call index to reset（リセットするツール呼び出しインデックス）
   */
  resetIndex(index: number): void {
    this.buffers.set(index, '');
    this.depths.set(index, 0);
    this.inStrings.set(index, false);
    this.escapes.set(index, false);
    this.toolCallMeta.set(index, {});
    this.namelessToolCallIndices.delete(index);
    for (const [providerIndex, actualIndex] of this.pendingIndexRemaps) {
      if (providerIndex === index || actualIndex === index) {
        this.pendingIndexRemaps.delete(providerIndex);
      }
    }
  }

  /**
   * Resets the entire parser state for processing a new stream
   *
   * Clears all accumulated buffers, parsing states, metadata, and counters.
   * Allows the parser to be reused for multiple independent streams without
   * data leakage between sessions.
   *
   * 日本語
   * 新しいストリームを処理するため、パーサ全体の状態をリセットする。
   *
   * 蓄積したバッファ、解析状態、メタデータ、カウンターをすべて消去する。セッション間で
   * データが漏れることなく、パーサを複数の独立したストリームに再利用できる。
   */
  reset(): void {
    this.buffers.clear();
    this.depths.clear();
    this.inStrings.clear();
    this.escapes.clear();
    this.toolCallMeta.clear();
    this.namelessToolCallIndices.clear();
    this.idToIndexMap.clear();
    this.pendingIndexRemaps.clear();
    this.nextAvailableIndex = 0;
    this.conflictingToolCallIdentity = false;
    this.invalidToolCallIndex = false;
  }

  /**
   * Gets the current accumulated buffer content for a specific index
   *
   * 日本語
   * 指定したインデックスについて、現在蓄積されているバッファの内容を取得する。
   *
   * @param index - The tool call index to retrieve buffer for（バッファを取得するツール呼び出しインデックス）
   * @returns The current buffer content for the specified index (empty string if not found)
   *   （指定インデックスの現在のバッファ内容。見つからなければ空文字列）
   */
  getBuffer(index: number): string {
    return this.buffers.get(index) || '';
  }

  /**
   * Gets the current parsing state information for a specific index
   *
   * 日本語
   * 指定したインデックスの現在の解析状態の情報を取得する。
   *
   * @param index - The tool call index to get state information for（状態を取得するツール呼び出しインデックス）
   * @returns Object containing current parsing state (depth, inString, escape)
   *   （現在の解析状態 depth・inString・escape を含むオブジェクト）
   */
  getState(index: number): {
    depth: number;
    inString: boolean;
    escape: boolean;
  } {
    return {
      depth: this.depths.get(index) || 0,
      inString: this.inStrings.get(index) || false,
      escape: this.escapes.get(index) || false,
    };
  }

  /**
   * Checks whether any buffered tool call has incomplete JSON at stream end.
   *
   * A tool call is considered incomplete when its JSON parsing state indicates
   * the buffer was truncated mid-stream:
   * - depth > 0: unclosed braces/brackets remain
   * - inString === true: still inside a string literal
   *
   * This is critical for detecting output truncation that the LLM provider
   * may not report correctly via finish_reason (e.g. reporting "stop" or
   * "tool_calls" instead of "length" when output was actually cut off).
   *
   * 日本語
   * ストリーム終了時に、バッファ済みのツール呼び出しのいずれかが不完全な JSON を持つか確認する。
   *
   * JSON の解析状態が、ストリームの途中でバッファが切れたことを示す場合、そのツール呼び出しは
   * 不完全とみなす:
   * - depth > 0: 閉じていない波括弧・角括弧が残っている
   * - inString === true: まだ文字列リテラルの内側にいる
   *
   * これは、LLM プロバイダーが finish_reason で正しく報告しないことがある出力の切り詰めを検出する
   * うえで重要である（実際には出力が切れたのに "length" ではなく "stop" や "tool_calls" を報告する等）。
   * 【補足】converter.ts はこの結果をもとに finish_reason を "length"（MAX_TOKENS）に書き換えうる
   * （types.ts の RequestContext.pendingTruncationOverride を参照）。
   *
   * @returns true if at least one tool call buffer has incomplete JSON
   *   （少なくとも 1 つのツール呼び出しバッファが不完全な JSON を持てば true）
   */
  hasIncompleteToolCalls(): boolean {
    return this.getIncompleteToolCallName() !== undefined;
  }

  /** The name of the first named tool call whose JSON is still incomplete. （JSON がまだ不完全な、最初の名前付きツール呼び出しの名前） */
  getIncompleteToolCallName(): string | undefined {
    for (const [index] of this.buffers.entries()) {
      const meta = this.toolCallMeta.get(index);
      if (!meta?.name) continue;

      const depth = this.depths.get(index) || 0;
      const inString = this.inStrings.get(index) || false;
      if (depth > 0 || inString) {
        return meta.name;
      }
    }
    return undefined;
  }
}
