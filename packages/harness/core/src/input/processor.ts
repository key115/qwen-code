/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Core 6-stage input processing pipeline.
 *
 * `processUserInput()` is the single shared entry point for both TUI and SDK
 * paths. It transforms raw user input into a set of `Message[]` ready to be
 * appended to the conversation history before the next API call.
 *
 * Stages:
 *   0. Input normalisation (string | ModelInputContentBlock[])
 *   1. PastedContent image pipeline (resize + store + metadata)
 *   2. bridgeOrigin safety gate (limit dangerous slash commands from SDK)
 *   3. Pre-routing intercepts (ultraplan keyword detection)
 *   4. Attachment collection (getAttachmentMessages; deferred for bash)
 *   5. Branch routing (bash / slash-command / text-prompt)
 *   6. Image metadata annotation message
 *
 * 日本語
 * 6 段階からなる中核の入力処理パイプライン。
 *
 * `processUserInput()` は TUI と SDK の両経路が共通で使う唯一の入口。生のユーザー入力を、
 * 次の API 呼び出しの前に会話履歴へ追加できる `Message[]` の集まりに変換する。
 *
 * 段階:
 *   0. 入力の正規化（string | ModelInputContentBlock[]）
 *   1. PastedContent の画像パイプライン（リサイズ＋保存＋メタデータ）
 *   2. bridgeOrigin 安全ゲート（SDK からの危険なスラッシュコマンドを制限）
 *   3. ルーティング前の割り込み処理（ultraplan キーワード検出）
 *   4. 添付の収集（getAttachmentMessages。bash の場合は後回し）
 *   5. 分岐ルーティング（bash / スラッシュコマンド / 通常のテキストプロンプト）
 *   6. 画像メタデータの注釈メッセージ
 */

// 【補足】このファイルの役割: ユーザーが入力した 1 件のコマンドを、LLM に送る会話メッセージ群に変換する中心処理。
// 呼び出し元: 同ディレクトリの executor.ts（executeUserInput() がコマンドごとに processUserInput() を呼ぶ）。
// 主な関連ファイル:
// - image-pipeline.ts / text-expander.ts: 貼り付け画像とプレースホルダーの処理
// - ../attachments/get-attachments.ts: @ファイル参照やメモリ等の「添付（attachment）」メッセージ生成
// - ../skills/selectedSkillActivation.ts: ユーザーが選んだスキルの有効化
// - UserPromptSubmit フック（context.hookCoordinator 経由）: プロンプト送信前にユーザー定義スクリプトを実行
// bash 実行やスラッシュコマンドの実際の処理は、CLI 層がコールバック（onBashCommand 等）として注入する。

import path from 'node:path';
import { getSkillListingConfig } from '../attachments/generators/skill-generators.js';
import { getModelVisibleSkillsForTools } from '../workflows/workflow-skills.js';
import { randomUUID } from 'node:crypto';
import { getBusinessInfoFromContext } from '../utils/sessionIdContext.js';
import { collectConversationModelDisplayName } from '../core/agent-lifecycle-state.js';

import type { Message } from '../protocol/transcript/message.js';
import type {
  ModelImageBlock,
  ModelInputContentBlock,
  ModelStreamUserContent,
} from '../provider/modelStreamRequest.js';

import {
  createUserMessage,
  createSystemMessage,
  modelInputToTranscriptBlock,
} from '../protocol/transcript/conversions.js';
import { getAttachmentMessages } from '../attachments/get-attachments.js';
import { createAttachmentMessage } from '../attachments/factory.js';
import type { AttachmentMessage } from '../attachments/types.js';
import { snapshotAttachmentDeltaState } from '../attachments/transcript-state.js';
import {
  SKILL_TOOL_NAME,
  TASK_UPDATE_TOOL_NAME,
  WRITE_TODOS_TOOL_NAME,
} from '../tools/tool-names.js';
import { HookEventName, truncateHookOutput } from '../hooks/types.js';

import {
  ImageResizeError,
  decodeBase64ImageData,
  maybeResizeAndDownsampleImageBuffer,
  createImageMetadataText,
} from '../utils/imageReader.js';
import { extractUserVisiblePromptText } from '../utils/promptTextUtils.js';

import {
  filterOrphanedImages,
  parseImagePlaceholderIds,
  restoreImagePlaceholderText,
} from './text-expander.js';
import {
  processPastedImages,
  addImageMetadataMessage,
} from './image-pipeline.js';
import type { DegradedPastedImage } from './image-pipeline.js';
import { coreEvents } from '../utils/events.js';
import { prepareImageBlocks, type ImagePreparationContext } from '../hooks/imagePrepare.js';
import type {
  ProcessInputRequest,
  ProcessInputResult,
  ProcessInputContext,
} from './types.js';
import {
  activateSelectedSkills,
  SelectedSkillActivationError,
} from '../skills/selectedSkillActivation.js';

// ---------------------------------------------------------------------------
// Extended context — routing callbacks injected by the CLI layer
// （拡張コンテキスト — CLI 層が注入するルーティング用コールバック）
// ---------------------------------------------------------------------------

/**
 * Extended context that adds optional CLI-specific routing callbacks to
 * `ProcessInputContext`.
 *
 * Both callbacks are optional. When absent:
 *   - `onBashCommand` → bash input is treated as a noop (shouldQuery: false).
 *   - `onSlashCommand` → slash input is treated as a plain text prompt (model receives it).
 *
 * 日本語
 * `ProcessInputContext` に、CLI 固有の任意のルーティング用コールバックを加えた拡張コンテキスト。
 *
 * どちらのコールバックも省略可能。省略した場合:
 *   - `onBashCommand` → bash 入力は何もしない（shouldQuery: false）。
 *   - `onSlashCommand` → スラッシュ入力は普通のテキストプロンプトとして扱う（モデルがそのまま受け取る）。
 * 【補足】core パッケージは UI やコマンド実装に依存しないよう、具体的な処理を関数として受け取る（依存性逆転）。
 */
export interface ProcessInputFullContext extends ProcessInputContext {
  /**
   * Execute a bash/shell command.
   * Called when `commandMode === 'bash'`.
   * Model-facing attachments are collected centrally after this callback
   * confirms `shouldQuery`, so `attachmentMessages` is empty on this route.
   * Returns `{ messages: [], shouldQuery: false }` if omitted.
   *
   * 日本語
   * bash/シェルコマンドを実行する。`commandMode === 'bash'` のときに呼ばれる。
   * モデル向けの添付は、このコールバックが `shouldQuery` を確定させた後にまとめて収集するので、
   * この経路では `attachmentMessages` は空。
   * 省略時は `{ messages: [], shouldQuery: false }` を返す。
   */
  onBashCommand?: (
    input: string,
    attachmentMessages: AttachmentMessage[],
  ) => Promise<ProcessInputResult>;

  /**
   * Execute a slash command (TUI commands like /model, /compact, etc.).
   * Called when input starts with `/` and `skipSlashCommands` is false.
   * Falls through to text-prompt routing if omitted.
   *
   * 日本語
   * スラッシュコマンド（/model、/compact などの TUI コマンド）を実行する。
   * 入力が `/` で始まり、`skipSlashCommands` が false のときに呼ばれる。
   * 省略時は通常のテキストプロンプトとしての処理に進む。
   * 【補足】戻り値が `false` のときは「スラッシュコマンドとして扱わなかった」を意味し、テキストプロンプト処理に戻る。
   */
  onSlashCommand?: (
    input: string,
    precedingInputBlocks: readonly ModelInputContentBlock[],
    imageContentBlocks: readonly ModelInputContentBlock[],
    attachmentMessages: AttachmentMessage[],
  ) => Promise<ProcessInputResult | false>;

  /**
   * Resolve whether a slash command from a bridge/remote client is safe to run.
   * Unknown slash input returns `null` and stays plain text.
   *
   * 日本語
   * ブリッジ/リモートのクライアントから来たスラッシュコマンドを実行してよいか判定する。
   * 未知のスラッシュ入力は `null` を返し、普通のテキストのまま扱われる。
   * 【補足】戻り値は同期値でも Promise でもよい（`Promise<X> | X` のユニオン型）。呼び出し側は await で両方に対応する。
   */
  onBridgeSlashCommand?: (
    input: string,
  ) =>
    | Promise<{ allow: true } | { allow: false; message: string } | null>
    | { allow: true }
    | { allow: false; message: string }
    | null;
}

// ---------------------------------------------------------------------------
// resizeImageBlocks — shared image resize for ModelInputContentBlock[] input
// （ModelInputContentBlock[] 形式の入力向けの共通画像リサイズ）
// ---------------------------------------------------------------------------

/**
 * Resize and validate all image blocks in a ModelInputContentBlock[] array.
 * Invalid base64 image data rejects the operation before provider submission.
 *
 * 日本語
 * ModelInputContentBlock[] 配列内のすべての画像ブロックをリサイズ・検証する。
 * base64 の画像データが不正なら、プロバイダーに送る前に処理を失敗させる。
 * 【補足】SDK やリモートから届いた画像ブロック付き入力（ステージ 0）で使われる。
 * base64 以外（URL 参照など）の画像はそのまま通す。最後に prepareImageBlocks() でアップロード等の前処理を行う。
 * 呼び出し元は processUserInput() のほか、../attachments/get-attachments.ts など。
 */
export async function resizeImageBlocks(
  blocks: readonly ModelInputContentBlock[],
  options: ImagePreparationContext = {},
): Promise<{ blocks: ModelInputContentBlock[]; metadataTexts: string[] }> {
  const resized: ModelInputContentBlock[] = [];
  const metadataTexts: string[] = [];

  for (const block of blocks) {
    if (block.type === 'image') {
      if (block.source.type !== 'base64') {
        resized.push(block);
        continue;
      }
      const buf = decodeBase64ImageData(block.source.data);
      const result = await maybeResizeAndDownsampleImageBuffer(
        buf,
        buf.length,
        block.source.mediaType.split('/')[1] ?? 'png',
      );
      const imageBlock: ModelImageBlock = {
        ...block,
        source: {
          type: 'base64',
          mediaType: `image/${result.mediaType}`,
          data: result.buffer.toString('base64'),
        },
      };
      if (result.dimensions) {
        const meta = createImageMetadataText(result.dimensions);
        if (meta) metadataTexts.push(meta);
      }
      resized.push(imageBlock);
    } else {
      resized.push(block);
    }
  }

  const uploaded = await prepareImageBlocks(resized, options);
  return { blocks: uploaded, metadataTexts };
}

// 【補足】画像処理エラーを「API を呼ばずにエラーを表示して終わる」結果に変換する。
// システムメッセージ（エラー表示）と、SDK 向けの resultText / errorCode を持つ。
function imageProcessingErrorResult(
  error: ImageResizeError,
): ProcessInputResult {
  const message =
    `Unable to attach image because it could not be decoded completely or read from its source. ` +
    `Export the original image as a new JPEG or PNG file and try again. ` +
    `Image processing error: ${error.message}`;
  return {
    messages: [createSystemMessage('error', message, 'error') as Message],
    shouldQuery: false,
    resultText: message,
    resultIsError: true,
    terminalReason: 'image_processing_failed',
    errorCode: 'IMAGE_PROCESSING_FAILED',
  };
}

/**
 * Convert an image-stage failure into a user-facing result, or rethrow if it is
 * not an image-processing error. Shared by the direct-block and pasted-image
 * stages so both surface undecodable images identically.
 *
 * 日本語
 * 画像段階の失敗をユーザー向けの結果に変換する。画像処理エラーでなければ再送出する。
 * ブロック直接入力の段階と貼り付け画像の段階で共有し、デコードできない画像をどちらでも同じ形で表示する。
 */
function handleImageStageError(error: unknown): ProcessInputResult {
  if (error instanceof ImageResizeError) {
    return imageProcessingErrorResult(error);
  }
  throw error;
}

/**
 * Project processed image blocks onto the URL form exposed to submit hooks.
 * Only successfully resolved HTTP(S) image URLs are exposed. Base64 data and
 * non-HTTP URL schemes remain available to inference but are omitted here.
 *
 * 日本語
 * 処理済みの画像ブロックを、送信フック（UserPromptSubmit）に公開する URL 形式に変換する。
 * 正常に解決された HTTP(S) の画像 URL だけを公開する。base64 データや HTTP 以外の URL スキームは
 * 推論（モデル）には渡るが、ここでは除外する。
 */
function extractHookImageUrls(
  blocks: readonly ModelInputContentBlock[],
): string[] | undefined {
  const urls: string[] = [];
  for (const block of blocks) {
    if (block.type !== 'image' || block.source.type !== 'url') continue;
    try {
      const protocol = new URL(block.source.url).protocol;
      if (protocol === 'http:' || protocol === 'https:') {
        urls.push(block.source.url);
      }
    } catch {
      // Invalid and non-resolved image references are not part of image_urls.
      // 不正な、または解決されていない画像参照は image_urls に含めない（new URL() が例外を投げる場合）。
    }
  }
  return urls.length > 0 ? urls : undefined;
}

// ---------------------------------------------------------------------------
// Pasted-path text fallback
// （貼り付けパスのテキストへのフォールバック）
// ---------------------------------------------------------------------------

/** Map each degraded paste ID to the path text that replaces its placeholder. */
// 劣化した各貼り付け ID を、そのプレースホルダーを置き換えるパス文字列に対応付ける。
function buildDegradedPlaceholderTexts(
  degraded: readonly DegradedPastedImage[],
): ReadonlyMap<number, string> {
  return new Map(degraded.map((image) => [image.id, image.sourcePath]));
}

/**
 * Rewrite `[Image #N]` placeholders of degraded pastes back to their path text,
 * for both plain-string and block-array input.
 *
 * 日本語
 * 劣化した貼り付けの `[Image #N]` プレースホルダーをパス文字列に書き戻す。
 * 文字列入力とブロック配列入力の両方に対応する（配列ならテキストブロックだけを書き換える）。
 */
function restoreDegradedPlaceholders(
  input: ModelStreamUserContent,
  replacements: ReadonlyMap<number, string>,
): ModelStreamUserContent {
  if (typeof input === 'string') {
    return restoreImagePlaceholderText(input, replacements);
  }
  return input.map((block) =>
    block.type === 'text'
      ? {
          ...block,
          text: restoreImagePlaceholderText(block.text, replacements),
        }
      : block,
  );
}

/**
 * Report the fallback out of band. The turn itself keeps going, so this must not
 * enter the transcript as an error result.
 *
 * 日本語
 * フォールバックが起きたことを、本流とは別経路（out of band）で通知する。
 * ターン自体は続行するので、エラー結果としてトランスクリプトに入れてはならない。
 * 【補足】coreEvents.emitFeedback() で警告を出し、omitFromTranscript: true で会話記録には残さない。
 */
function notifyDegradedPastedImages(
  degraded: readonly DegradedPastedImage[],
): void {
  const paths = degraded.map((image) => image.sourcePath).join(', ');
  coreEvents.emitFeedback(
    'warning',
    `No readable image found, kept as plain text: ${paths}`,
    undefined,
    { omitFromTranscript: true },
  );
}

// ---------------------------------------------------------------------------
// processUserInput — main entry point
// （メインの入口）
// ---------------------------------------------------------------------------

// 【補足】1 件のユーザー入力を処理する公開関数。実処理は processUserInputWithBaseline() に任せ、
// ここでは「失敗したら添付の状態を処理前に戻す」ことだけを保証する（try/catch によるロールバック）。
export async function processUserInput(
  request: ProcessInputRequest,
  context: ProcessInputFullContext,
): Promise<ProcessInputResult> {
  // Attachments generated for a rejected or failed input never reach history,
  // so generators must not keep treating them as announced.
  //
  // 日本語
  // 拒否・失敗した入力のために生成された添付は履歴に入らないので、
  // 生成側がそれらを「通知済み」として扱い続けてはならない。
  // 【補足】例えば「このファイルは既にモデルに見せた」という記録が残ると、次のターンで再送されなくなる。
  const restoreAttachmentDeltaState = snapshotAttachmentDeltaState(
    context.attachmentCtx,
  );
  try {
    return await processUserInputWithBaseline(
      request,
      context,
      restoreAttachmentDeltaState,
    );
  } catch (error) {
    restoreAttachmentDeltaState();
    throw error;
  }
}

// 【補足】processUserInput() の本体。冒頭のコメントにある 0〜6 の段階を順に実行する。
// restoreAttachmentDeltaState は、途中で「API を呼ばずに終わる」結果になった場合などに
// 添付状態を巻き戻すため、finalizeInputResult() に引き渡される。
async function processUserInputWithBaseline(
  request: ProcessInputRequest,
  context: ProcessInputFullContext,
  restoreAttachmentDeltaState: () => void,
): Promise<ProcessInputResult> {
  const {
    input,
    preExpansionInput: _preExpansionInput,
    suppressWorkflowKeyword,
    commandMode,
    pastedContents: rawPastedContents,
    uuid,
    promptId,
    requestSetId,
    isMeta,
    isVisibleInTranscriptOnly,
    skipAttachments = false,
    skipSlashCommands = false,
    selectedSkills,
    bridgeOrigin = false,
    querySource,
  } = request;
  // 【補足】上は分割代入（destructuring）。`skipAttachments = false` のように既定値も指定できる。
  // `preExpansionInput: _preExpansionInput` は別名を付けて取り出す書き方。

  /**
   * Whether a human typed this into the local composer.
   *
   * `querySource` alone does not say that — it names a transport, not an
   * author. Inbound cross-session messages flush through this same path
   * carrying `querySource: 'tui'`, and `injectPeerFilePrefix` deliberately
   * prefixes them with `@"path"` refs so the mention pipeline reads them. So
   * without `!isMeta` a peer could put `@name` in a message body and have this
   * session inject a reminder naming a SendMessage token back at it — two
   * sessions steering each other. `commandMode === 'prompt'` additionally
   * excludes bash mode, where `@` is shell syntax rather than prose.
   *
   * Computed once, here, so every call site downstream passes a value that is
   * true of the data rather than re-deriving the rule or faking an input to it.
   *
   * 日本語
   * ローカルの入力欄（composer）に人間が入力したものかどうか。
   *
   * `querySource` だけではそれは分からない。querySource は通信路の名前であって、書いた人ではない。
   * 他セッションから届いたメッセージも `querySource: 'tui'` でこの同じ経路を通って流れ込み、
   * しかも `injectPeerFilePrefix` がメンション処理に読ませるため意図的に `@"path"` 参照を前置する。
   * そのため `!isMeta` がないと、ピアがメッセージ本文に `@name` を書くだけで、このセッションが
   * そのピアを指す SendMessage トークン付きのリマインダーを注入してしまう — 2 つのセッションが
   * 互いを操り合う状態になる。さらに `commandMode === 'prompt'` で bash モードを除外する
   * （bash では `@` は文章ではなくシェルの構文だから）。
   *
   * ここで 1 回だけ計算するので、下流のすべての呼び出し箇所は、規則を導出し直したり
   * 入力を偽装したりせず、データに即した値を渡せる。
   */
  const isTuiPrompt =
    querySource === 'tui' &&
    commandMode === 'prompt' &&
    !isMeta &&
    !bridgeOrigin;
  // 【補足】通常のユーザープロンプトか（通信路は問わず、メタメッセージでも bash でもない）。
  const isRegularUserPrompt = commandMode === 'prompt' && !isMeta;

  // 【補足】スキル選択はプロンプト入力とだけ組み合わせられる（bash 等と一緒なら例外）。
  if (selectedSkills?.length && commandMode !== 'prompt') {
    throw new SelectedSkillActivationError(
      'selected_skills can only be combined with prompt input.',
    );
  }

  const { config, sessionId } = context;

  // ──────────────────────────────────────────────────────────────────────────
  // Stage 0: Input normalisation
  // （ステージ 0: 入力の正規化）
  // ──────────────────────────────────────────────────────────────────────────

  // 【補足】入力は「文字列」か「ブロック配列（テキスト・画像など）」のどちらか。
  // - 文字列ならそのまま inputString にする
  // - 配列なら画像をリサイズ・検証し、最後のテキストブロックを inputString（コマンド判定に使う本文）、
  //   それより前のブロックを precedingInputBlocks（例: 先に添付された画像）として分ける
  // inputString はスラッシュコマンド判定や添付の収集に使われる。

  let inputString: string | null = null;
  let normalizedInput: ModelStreamUserContent = input;
  let precedingInputBlocks: ModelInputContentBlock[] = [];
  const stage0MetadataTexts: string[] = [];

  if (typeof input === 'string') {
    inputString = input;
  } else if (input.length > 0) {
    let processedBlocks: ModelInputContentBlock[];
    let metadataTexts: string[];
    try {
      // 【補足】`({ a, b } = obj)` は宣言済み変数への分割代入。括弧がないとブロック文と解釈されるため必要。
      ({ blocks: processedBlocks, metadataTexts } = await resizeImageBlocks(
        input,
        {
          signal: context.signal,
          config,
        },
      ));
    } catch (error) {
      return handleImageStageError(error);
    }
    stage0MetadataTexts.push(...metadataTexts);

    normalizedInput = processedBlocks;

    // Extract inputString from last text block
    // 最後のテキストブロックから inputString を取り出す
    const lastBlock = processedBlocks[processedBlocks.length - 1];
    if (lastBlock?.type === 'text') {
      inputString = lastBlock.text;
      precedingInputBlocks = processedBlocks.slice(0, -1);
    } else {
      // No trailing text block — all blocks are "preceding"
      // 末尾がテキストブロックでない場合、すべてのブロックを「前置ブロック」とする
      precedingInputBlocks = processedBlocks;
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Stage 1: PastedContent image pipeline (TUI path only)
  // （ステージ 1: 貼り付け画像のパイプライン。TUI 経路のみ）
  // ──────────────────────────────────────────────────────────────────────────

  // 【補足】手順:
  // 1. 入力から [Image #N] が消された画像（孤立画像）を除外する
  // 2. 画像が残っていれば、セッション用の画像ディレクトリと、プレースホルダーの出現順を決める
  // 3. processPastedImages() で API 用画像ブロックとメタデータ文を作る
  // 4. 画像として読めなかった貼り付けパスは、プレースホルダーを元のパス文字列に戻して警告を出す

  let imageContentBlocks: ModelInputContentBlock[] = [];
  let imagePasteIds: number[] = [];
  const stage1MetadataTexts: string[] = [];

  if (rawPastedContents) {
    // Run orphan filter: drop images whose [Image #N] was deleted from input
    // 孤立画像フィルターを実行: 入力から [Image #N] が削除された画像を除外する
    const finalInput = typeof input === 'string' ? input : (inputString ?? '');
    const filteredPastedContents = filterOrphanedImages(
      rawPastedContents,
      finalInput,
    );

    const hasImages = Object.values(filteredPastedContents).some(
      (c) => c.type === 'image',
    );

    if (hasImages) {
      // Session images directory: <projectTempDir>/images/<sessionId>/
      // セッションの画像ディレクトリ: <projectTempDir>/images/<sessionId>/
      const projectTempDir = config.storage.getProjectTempDir();
      const sessionImagesDir = path.join(projectTempDir, 'images', sessionId);

      // Ordered by [Image #N] appearance in the input string
      // 入力文字列中の [Image #N] の出現順に並べる
      const orderedIds =
        typeof input === 'string' ? parseImagePlaceholderIds(input) : undefined;

      let degradedImages: DegradedPastedImage[] = [];
      try {
        const pipeline = await processPastedImages(
          filteredPastedContents,
          sessionImagesDir,
          orderedIds,
          context.signal,
          { config },
        );

        imageContentBlocks = pipeline.imageContentBlocks;
        imagePasteIds = pipeline.imagePasteIds;
        stage1MetadataTexts.push(...pipeline.imageMetadataTexts);
        degradedImages = pipeline.degradedImages;
      } catch (error) {
        return handleImageStageError(error);
      }

      // A pasted path that is not a readable image (typo, unreachable share,
      // deleted file) carries no image bytes, but it is still valid text the
      // user typed. Put the path back into the prompt instead of rejecting the
      // whole turn, and tell the user out of band.
      //
      // 日本語
      // 読める画像ではない貼り付けパス（タイプミス、到達できない共有フォルダー、削除済みファイル）には
      // 画像のバイト列がないが、ユーザーが入力した有効なテキストではある。ターン全体を拒否する代わりに
      // パスをプロンプトに戻し、ユーザーには別経路で知らせる。
      if (degradedImages.length > 0) {
        const placeholderTexts = buildDegradedPlaceholderTexts(degradedImages);
        normalizedInput = restoreDegradedPlaceholders(
          normalizedInput,
          placeholderTexts,
        );
        if (inputString !== null) {
          inputString = restoreImagePlaceholderText(
            inputString,
            placeholderTexts,
          );
        }
        notifyDegradedPastedImages(degradedImages);
      }
    }
  }

  // 【補足】ユーザーに見える形のプロンプト本文（フックや表示用）。
  const userVisibleInputString = extractUserVisiblePromptText(normalizedInput);

  // Combined metadata for Stage 6
  // ステージ 6 で使う画像メタデータをまとめる（ステージ 0 と 1 の分を結合）
  // 【補足】hookImageBlocks / hookImageUrls は UserPromptSubmit フックに渡す画像情報の元になる。
  const allImageMetadataTexts = [
    ...stage0MetadataTexts,
    ...stage1MetadataTexts,
  ];
  const hookImageBlocks = [
    ...(typeof normalizedInput === 'string' ? [] : normalizedInput),
    ...imageContentBlocks,
  ];
  const hasImageInput = hookImageBlocks.some((block) => block.type === 'image');
  const hookImageUrls = extractHookImageUrls(hookImageBlocks);

  // ──────────────────────────────────────────────────────────────────────────
  // Stage 2: bridgeOrigin safety gate
  // （ステージ 2: bridgeOrigin 安全ゲート）
  // ──────────────────────────────────────────────────────────────────────────

  // 【補足】ブリッジ（リモートクライアント等）から来た `/` 始まりの入力について、
  // onBridgeSlashCommand() の判定結果で分岐する:
  // - allow: true  → スラッシュコマンドとして実行を許す（effectiveSkipSlash = false）
  // - allow: false → ユーザーメッセージとエラーを記録し、API を呼ばずに終了
  // - null / コールバックなし → そのまま（skipSlashCommands の値に従い、多くは普通のテキスト扱い）
  // 遠隔から危険なローカルコマンドを実行されるのを防ぐための関門。

  let effectiveSkipSlash = skipSlashCommands;

  if (bridgeOrigin && inputString?.startsWith('/')) {
    const bridgeDecision = await context.onBridgeSlashCommand?.(inputString);
    if (bridgeDecision?.allow === true) {
      effectiveSkipSlash = false;
    } else if (bridgeDecision?.allow === false) {
      const bridgeUserMessage = createUserMessage(inputString, {
        uuid: uuid ?? randomUUID(),
        permissionMode: config.getPermissionMode(),
      }) as Message;
      return finalizeInputResult(
        {
          messages: [
            bridgeUserMessage,
            createSystemMessage(
              'error',
              bridgeDecision.message,
              'error',
            ) as Message,
          ],
          shouldQuery: false,
          resultText: bridgeDecision.message,
          resultIsError: true,
        },
        allImageMetadataTexts,
        inputString,
        promptId,
        hookImageUrls,
        hasImageInput,
        context,
        requestSetId,
        restoreAttachmentDeltaState,
      );
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Stage 3: Pre-routing intercepts (ultraplan keyword)
  // （ステージ 3: ルーティング前の割り込み処理。ultraplan キーワード）
  // ──────────────────────────────────────────────────────────────────────────

  // Note: Ultraplan is a feature-flag-gated capability. When the flag is active
  // and the user's input (pre-expansion) contains the trigger keyword, we rewrite
  // the prompt and route to /ultraplan. This stub is where that logic lives.
  // The feature flag check (`feature('ULTRAPLAN')`) is intentionally omitted here
  // as the flag system is CLI-specific; pass ultraplan detection via context if needed.
  //
  // 日本語
  // 注: Ultraplan は機能フラグで制御される機能。フラグが有効で、ユーザーの（展開前の）入力に
  // トリガーキーワードが含まれる場合、プロンプトを書き換えて /ultraplan に回す。このスタブがその処理の置き場所。
  // フラグの仕組みは CLI 固有なので、機能フラグの確認（`feature('ULTRAPLAN')`）はここでは意図的に省いている。
  // 必要ならコンテキスト経由で ultraplan の検出結果を渡すこと。
  // 【補足】つまりこのステージは現状コード上は何もしない（コメントのみ）。

  // ──────────────────────────────────────────────────────────────────────────
  // Stage 4: Attachment collection
  // （ステージ 4: 添付の収集）
  // ──────────────────────────────────────────────────────────────────────────

  // A bash command may complete locally without a model request. Defer
  // attachment generation until the handler confirms otherwise so it can
  // first lock any model-facing process policy (such as MCP lazy mode).
  //
  // 日本語
  // bash コマンドはモデルへのリクエストなしにローカルで完了することがある。そこで、ハンドラーが
  // 「モデルに問い合わせる」と確定させるまで添付の生成を遅らせ、先にモデル向けのプロセス方針
  // （MCP の遅延モードなど）を確定できるようにする。
  // 【補足】「添付（attachment）」とは、@ファイル参照の内容、メモリ、スキル一覧、プランモードの指示など、
  // ユーザーの本文と一緒にモデルへ送る追加のコンテキストメッセージのこと。
  // collectCurrentAttachmentMessages は「今の状態で添付を集める」関数（後から何度でも呼べるようクロージャにしている）。
  const isBashInput = commandMode === 'bash' && inputString !== null;
  const collectCurrentAttachmentMessages = () =>
    collectAttachmentMessages({
      inputString,
      preExpansionInput: _preExpansionInput ?? inputString,
      skipAttachments,
      commandMode,
      effectiveSkipSlash,
      context,
      querySource,
      promptId,
      isTuiPrompt,
      isRegularUserPrompt,
      suppressWorkflowKeyword,
    });
  let attachmentMessages = isBashInput
    ? []
    : await collectCurrentAttachmentMessages();

  // ──────────────────────────────────────────────────────────────────────────
  // Stage 5: Branch routing
  // （ステージ 5: 分岐ルーティング）
  // ──────────────────────────────────────────────────────────────────────────

  // 【補足】入力の種類に応じて 3 つの経路に分かれる:
  // 1. bash モード → onBashCommand()
  // 2. `/` 始まり（スラッシュコマンド） → onSlashCommand()
  // 3. それ以外 → 通常のテキストプロンプトとしてユーザーメッセージを作り、モデルに問い合わせる
  // いずれも最後に finalizeInputResult()（ステージ 6 + フック実行）を通る。

  let result: ProcessInputResult;

  // ── Bash mode ──
  // （bash モード）
  if (commandMode === 'bash' && inputString !== null) {
    if (context.onBashCommand) {
      result = await context.onBashCommand(inputString, attachmentMessages);
    } else {
      // No bash handler (e.g. SDK path) — noop
      // bash ハンドラーがない（例: SDK 経路）場合は何もしない
      result = { messages: [], shouldQuery: false };
    }
    if (result.shouldQuery) {
      // The handler has completed its model-request preparation. Generate the
      // attachments against that final state and keep them with this request.
      //
      // 日本語
      // ハンドラーがモデルへのリクエストの準備を終えた。その最終状態に基づいて添付を生成し、
      // このリクエストのメッセージに含める。
      attachmentMessages = await collectCurrentAttachmentMessages();
      result = {
        ...result,
        messages: [...result.messages, ...attachmentMessages],
      };
    }
    return finalizeInputResult(
      result,
      allImageMetadataTexts,
      userVisibleInputString,
      promptId,
      hookImageUrls,
      hasImageInput,
      context,
      requestSetId,
      restoreAttachmentDeltaState,
    );
  }

  // ── Slash command ──
  // （スラッシュコマンド）
  if (
    inputString !== null &&
    inputString.trim().startsWith('/') &&
    !effectiveSkipSlash
  ) {
    if (context.onSlashCommand) {
      const slashResult = await context.onSlashCommand(
        inputString,
        precedingInputBlocks,
        imageContentBlocks,
        attachmentMessages,
      );
      // 【補足】slashResult === false は「ハンドラーがスラッシュコマンドとして処理しなかった」（未知のコマンド等）。
      // その場合は forceTextPrompt: true で添付を集め直し、通常のテキストプロンプトとして扱う。
      // それ以外（処理された）場合は、選択スキルとの併用を禁止し、必要ならコマンド展開後のテキストで添付を補う。
      if (slashResult === false) {
        attachmentMessages = await collectAttachmentMessages({
          inputString,
          preExpansionInput: _preExpansionInput ?? inputString,
          skipAttachments,
          commandMode,
          effectiveSkipSlash,
          context,
          querySource,
          promptId,
          isTuiPrompt,
          isRegularUserPrompt,
          suppressWorkflowKeyword,
          forceTextPrompt: true,
        });
        result = processTextPrompt(
          normalizedInput,
          imageContentBlocks,
          imagePasteIds,
          attachmentMessages,
          uuid,
          config.getPermissionMode(),
          isMeta,
          isVisibleInTranscriptOnly,
        );
        result = await activateSelectedSkillsForPrompt(
          result,
          selectedSkills,
          context,
        );
      } else {
        if (selectedSkills?.length) {
          throw new SelectedSkillActivationError(
            'selected_skills cannot be combined with a handled slash command. Send the slash-prefixed text as literal prompt input instead.',
          );
        }
        result = await addPostSlashAttachmentsIfNeeded({
          slashResult,
          fallbackInputString: inputString,
          preExpansionInput: _preExpansionInput ?? inputString,
          skipAttachments,
          commandMode,
          effectiveSkipSlash,
          context,
          querySource,
          promptId,
          isRegularUserPrompt,
        });
      }
    } else {
      // No slash handler — fall through to text prompt (SDK path).
      // Re-collect attachments with forceTextPrompt so slash-like input
      // does not cause collectAttachmentMessages to skip collection.
      //
      // 日本語
      // スラッシュコマンドのハンドラーがない — テキストプロンプトとして処理を続ける（SDK 経路）。
      // forceTextPrompt を付けて添付を集め直す。そうしないと `/` で始まる入力のせいで
      // collectAttachmentMessages が収集をスキップしてしまう。
      attachmentMessages = await collectAttachmentMessages({
        inputString,
        preExpansionInput: _preExpansionInput ?? inputString,
        skipAttachments,
        commandMode,
        effectiveSkipSlash,
        context,
        querySource,
        promptId,
        isTuiPrompt,
        isRegularUserPrompt,
        forceTextPrompt: true,
      });
      result = processTextPrompt(
        normalizedInput,
        imageContentBlocks,
        imagePasteIds,
        attachmentMessages,
        uuid,
        config.getPermissionMode(),
        isMeta,
        isVisibleInTranscriptOnly,
      );
      result = await activateSelectedSkillsForPrompt(
        result,
        selectedSkills,
        context,
      );
    }
    return finalizeInputResult(
      result,
      allImageMetadataTexts,
      inputString,
      promptId,
      hookImageUrls,
      hasImageInput,
      context,
      requestSetId,
      restoreAttachmentDeltaState,
    );
  }

  // ── Text prompt (most common path) ──
  // （テキストプロンプト。最もよく通る経路）
  result = processTextPrompt(
    normalizedInput,
    imageContentBlocks,
    imagePasteIds,
    attachmentMessages,
    uuid,
    config.getPermissionMode(),
    isMeta,
    isVisibleInTranscriptOnly,
  );
  result = await activateSelectedSkillsForPrompt(
    result,
    selectedSkills,
    context,
  );

  // ──────────────────────────────────────────────────────────────────────────
  // Stage 6: Image metadata annotation
  // （ステージ 6: 画像メタデータの注釈）
  // ──────────────────────────────────────────────────────────────────────────

  // 【補足】ステージ 6 の実処理は finalizeInputResult() の中（画像メタデータ追加 → UserPromptSubmit フック実行）。
  // bash / スラッシュ / ブリッジ拒否の各経路も、早期 return の際に同じ finalizeInputResult() を通る。

  return finalizeInputResult(
    result,
    allImageMetadataTexts,
    userVisibleInputString,
    promptId,
    hookImageUrls,
    hasImageInput,
    context,
    requestSetId,
    restoreAttachmentDeltaState,
  );
}

// 【補足】ユーザーが明示的に選んだスキル（selectedSkills）を有効化し、結果に反映する。
// - スキル選択がなければ何もしない
// - モデルに問い合わせない入力（shouldQuery: false）とは組み合わせられないので例外
// - スキル有効化のメッセージをユーザーメッセージより前に置く（モデルが先にスキルの指示を読むため【推測】）
// - 許可ツール一覧は「スキルの分 ∪ 元の分」を Set で重複除去して結合。モデル/effort はスキル側の指定を優先
// `...(cond ? { allowedTools } : {})` は「条件が真のときだけプロパティを足す」TypeScript/JS の定番パターン。
async function activateSelectedSkillsForPrompt(
  result: ProcessInputResult,
  selectedSkills: ProcessInputRequest['selectedSkills'],
  context: ProcessInputFullContext,
): Promise<ProcessInputResult> {
  if (!selectedSkills?.length) return result;
  if (!result.shouldQuery) {
    throw new SelectedSkillActivationError(
      'selected_skills require input that starts a model query.',
    );
  }

  const activation = await activateSelectedSkills(
    context.config,
    selectedSkills,
  );
  const allowedTools = Array.from(
    new Set([
      ...(activation.allowedTools ?? []),
      ...(result.allowedTools ?? []),
    ]),
  );
  return {
    ...result,
    messages: [...activation.messages, ...result.messages],
    skillActivations: activation.skillActivations,
    ...(allowedTools.length > 0 ? { allowedTools } : {}),
    model: activation.model ?? result.model,
    effort: activation.effort ?? result.effort,
  };
}

// 【補足】スラッシュコマンドが処理され、かつモデルに問い合わせる場合（プロンプト型コマンド）に、
// コマンドが展開した後のテキスト（attachmentInput）を元に添付を集めて追加する。
// 例: カスタムコマンドが展開したプロンプトに @ファイル参照が含まれていれば、その内容を添付する。
// すでに結果に添付メッセージが含まれていれば（ハンドラー側で処理済み）、二重に追加しない。
// 引数をオブジェクト 1 つで受け取り分割代入しているのは、引数が多いため（名前付き引数の代わり）。
async function addPostSlashAttachmentsIfNeeded({
  slashResult,
  fallbackInputString,
  preExpansionInput,
  skipAttachments,
  commandMode,
  effectiveSkipSlash,
  context,
  querySource,
  promptId,
  isRegularUserPrompt,
}: {
  slashResult: ProcessInputResult;
  fallbackInputString: string;
  preExpansionInput?: string | null;
  skipAttachments: boolean;
  commandMode: ProcessInputRequest['commandMode'];
  effectiveSkipSlash: boolean;
  context: ProcessInputFullContext;
  querySource: ProcessInputRequest['querySource'];
  promptId: string | undefined;
  isRegularUserPrompt: boolean;
}): Promise<ProcessInputResult> {
  if (!slashResult.shouldQuery || hasAttachmentMessage(slashResult.messages)) {
    return slashResult;
  }

  const postSlashAttachmentInput =
    slashResult.attachmentInput ?? fallbackInputString;
  const postSlashAttachments = await collectAttachmentMessages({
    inputString: postSlashAttachmentInput,
    preExpansionInput: preExpansionInput ?? fallbackInputString,
    skipAttachments,
    commandMode,
    effectiveSkipSlash,
    context,
    querySource,
    promptId,
    // The text here is what a slash command *expanded to*, not what the user
    // typed, so it is not a composer prompt. Stated directly rather than
    // reached by faking an input to the rule: the answer does not depend on the
    // caller, and a reader should not have to work out that `isMeta: true` was
    // a lever rather than a fact.
    //
    // 日本語
    // ここでのテキストはスラッシュコマンドが *展開した結果* であり、ユーザーが入力したものではないので、
    // 入力欄（composer）のプロンプトではない。規則への入力を偽装して導くのではなく、直接 false と書いている。
    // 答えは呼び出し元に依存しないし、`isMeta: true` が事実ではなく値を操作するための「てこ」だったと
    // 読み手が推理しなくて済むようにするため。
    isTuiPrompt: false,
    isRegularUserPrompt,
    forceTextPrompt: true,
  });

  if (postSlashAttachments.length === 0) {
    return slashResult;
  }

  return {
    ...slashResult,
    messages: [...slashResult.messages, ...postSlashAttachments],
  };
}

// 【補足】メッセージ一覧に添付メッセージ（type === 'attachment'）が 1 件でも含まれるか。
function hasAttachmentMessage(messages: readonly Message[]): boolean {
  return messages.some((message) => message.type === 'attachment');
}

// 【補足】ユーザー入力に付随する添付メッセージを集める。実体は ../attachments/get-attachments.ts の getAttachmentMessages()。
// 収集しない条件（shouldExtractAttachments が false）:
// - バッチの 2 件目以降（skipAttachments）、または本文がない
// - 通常のプロンプトで `/` で始まり、スラッシュとして扱う予定の入力（スラッシュ処理の後で必要に応じて集める）
//   ただし forceTextPrompt が true ならテキストとして扱うので収集する
// 渡しているオプションの例: 有効なスキル一覧、TODO/タスクツールの有無、ultracode（ワークフローキーワード）の状態、
// 初回ターンかどうか、診断用の情報（どの段階で収集したか）など。
async function collectAttachmentMessages({
  inputString,
  preExpansionInput,
  skipAttachments,
  commandMode,
  effectiveSkipSlash,
  context,
  querySource,
  promptId,
  isTuiPrompt,
  isRegularUserPrompt,
  suppressWorkflowKeyword = false,
  forceTextPrompt = false,
}: {
  inputString: string | null;
  preExpansionInput?: string | null;
  skipAttachments: boolean;
  commandMode: ProcessInputRequest['commandMode'];
  effectiveSkipSlash: boolean;
  context: ProcessInputFullContext;
  querySource: ProcessInputRequest['querySource'];
  promptId: string | undefined;
  /** Whether a human typed this into the local composer. */
  // ローカルの入力欄に人間が入力したものかどうか。
  isTuiPrompt: boolean;
  /** Whether this is a non-meta user prompt rather than an internal turn. */
  // 内部的なターンではなく、メタでない（通常の）ユーザープロンプトかどうか。
  isRegularUserPrompt: boolean;
  suppressWorkflowKeyword?: boolean;
  forceTextPrompt?: boolean;
}): Promise<AttachmentMessage[]> {
  const { attachmentCtx, config, externalContext } = context;
  const shouldExtractAttachments =
    !skipAttachments &&
    inputString !== null &&
    (forceTextPrompt ||
      commandMode !== 'prompt' ||
      effectiveSkipSlash ||
      !inputString.startsWith('/'));

  if (!shouldExtractAttachments) {
    return [];
  }

  return getAttachmentMessages(
    inputString,
    attachmentCtx,
    [], // queuedCommands are handled at the query() layer, not here. （キュー済みコマンドはここではなく query() 層で扱う）
    getModelVisibleSkillsForTools(
      config,
      config.getToolRegistry().hasToolEnabled(SKILL_TOOL_NAME)
        ? [SKILL_TOOL_NAME]
        : [],
    ),
    {
      signal: context.signal,
      isMainThread: querySource === 'tui',
      isTuiPrompt,
      isInitialTurn: context.isInitialTurn ?? false,
      isTodoToolEnabled: config
        .getToolRegistry()
        .hasToolEnabled(WRITE_TODOS_TOOL_NAME),
      isTaskUpdateToolEnabled: config
        .getToolRegistry()
        .hasToolEnabled(TASK_UPDATE_TOOL_NAME),
      taskStore: config.isTasksEnabled() ? config.getTaskStore() : undefined,
      preExpansionInput: preExpansionInput ?? inputString,
      suppressWorkflowKeyword,
      workflowKeywordTriggerEnabled: config.getWorkflowKeywordTriggerEnabled(),
      ultracodeActive: config.isUltracodeActive(
        await config.getModelProviderManager().getModel(config.getModel()),
      ),
      // ACP does not inherit new interactive/session policies implicitly.
      // ACP（Agent Client Protocol）経由では、新しい対話/セッション向けの方針を暗黙には引き継がない。
      ultracodeRegularUserPrompt: querySource !== 'acp' && isRegularUserPrompt,
      skillListingConfig: await getSkillListingConfig(config),
      diagnostics: {
        sessionId: context.sessionId,
        turnId: promptId,
        phase: forceTextPrompt ? 'input.slash_fallthrough' : 'input.pre_route',
      },
    },
    externalContext,
    config.planStateManager,
    context.messages,
  );
}

// 【補足】各経路の結果に最終処理をかける共通関数:
// 1. 画像メタデータの isMeta メッセージを追加（ステージ 6）
// 2. promptId が未設定の user メッセージに promptId を付ける（フックやトランスクリプトとの関連付け用）
// 3. applyBeforeHook() で UserPromptSubmit フックを実行し、その結果を反映する
async function finalizeInputResult(
  result: ProcessInputResult,
  imageMetadataTexts: string[],
  inputString: string | null,
  promptId: string | undefined,
  imageUrls: readonly string[] | undefined,
  hasImageInput: boolean,
  context: ProcessInputFullContext,
  requestSetId: string | undefined,
  restoreAttachmentDeltaState: () => void,
): Promise<ProcessInputResult> {
  const withImageMetadata = addImageMetadataMessage(result, imageMetadataTexts);
  if (promptId) {
    for (const message of withImageMetadata.messages) {
      if (message.type === 'user' && !message.promptId) {
        message.promptId = promptId;
      }
    }
  }
  return applyBeforeHook(
    withImageMetadata,
    inputString,
    promptId,
    imageUrls,
    hasImageInput,
    context,
    requestSetId,
    restoreAttachmentDeltaState,
  );
}

// 【補足】プロンプト送信前フック（UserPromptSubmit）を実行し、結果を反映する。
// 実行しない条件: モデルに問い合わせない / promptId がない / 本文も画像もない。
// フックの結果による分岐:
// - blocked（ブロック）: 添付状態を巻き戻し、元のメッセージを捨ててエラー表示だけにする（shouldQuery: false）
// - stopped（continue:false で停止）: 元のメッセージに停止理由のメタメッセージを足し、hookStop を設定して終了
// - sessionTitle: セッションのタイトルを保存
// - stdoutForModel / additionalContext: 次の添付としてモデルに渡すため attachmentCtx.pendingHookOutputs に積む
// - pendingAttachments: フックが追加した添付メッセージを結果の末尾に足す
// 【補足】フック = ユーザーが設定ファイルで登録する外部スクリプト。プロンプトの検査・拒否・文脈の追加などができる。
async function applyBeforeHook(
  result: ProcessInputResult,
  inputString: string | null,
  promptId: string | undefined,
  imageUrls: readonly string[] | undefined,
  hasImageInput: boolean,
  context: ProcessInputFullContext,
  requestSetId: string | undefined,
  restoreAttachmentDeltaState: () => void,
): Promise<ProcessInputResult> {
  if (!result.shouldQuery || !promptId || (!inputString && !hasImageInput)) {
    return result;
  }

  const hookPrompt = inputString ?? '';
  // 【補足】`Parameters<typeof fn>` は関数 fn の引数リストの型（タプル型）を取り出すユーティリティ型。
  // 必須の引数を先に詰め、条件に応じて signal や帰属情報を push で後ろに追加してから、スプレッドで呼び出す。
  const hookArgs: Parameters<typeof context.hookCoordinator.fireBefore> = [
    promptId,
    hookPrompt,
    imageUrls,
    requestSetId,
  ];
  if (
    context.businessId !== undefined ||
    context.requestPreparationTiming ||
    context.conversationFeatures
  ) {
    const business = getBusinessInfoFromContext();
    const selectedModelKey =
      business?.id === context.businessId ? business?.model_key : undefined;
    hookArgs.push(
      context.signal,
      {
        conversationFeatures: context.conversationFeatures,
        businessId: context.businessId,
        selectedModelDisplayName: await collectConversationModelDisplayName(
          context.config,
          selectedModelKey,
          context.signal,
        ),
        requestSetId,
        turnTiming: context.requestPreparationTiming?.turn.snapshot(),
      }
    );
  } else if (context.signal) {
    hookArgs.push(context.signal);
  }
  const hookResult = await context.hookCoordinator.fireBefore(...hookArgs);
  if (!hookResult) {
    return result;
  }

  const hookAttachmentMessages =
    hookResult.pendingAttachments?.map((attachment) =>
      createAttachmentMessage(attachment),
    ) ?? [];

  if (hookResult.blocked) {
    restoreAttachmentDeltaState();
    return {
      ...result,
      messages: [
        ...hookAttachmentMessages,
        createSystemMessage(
          'error',
          'Agent execution blocked by hook',
          'error',
        ) as Message,
      ],
      shouldQuery: false,
    };
  }

  if (hookResult.stopped) {
    const stopMsg = hookResult.stopReason
      ? `Operation stopped by hook: ${hookResult.stopReason}`
      : 'Operation stopped by hook';
    const stopMessage = createUserMessage(stopMsg, { isMeta: true }) as Message;
    if (stopMessage.type === 'user') {
      stopMessage.promptId = promptId;
    }
    return {
      ...result,
      messages: [...result.messages, ...hookAttachmentMessages, stopMessage],
      shouldQuery: false,
      hookStop: {
        ...(hookResult.stopReason ? { stopReason: hookResult.stopReason } : {}),
      },
    };
  }

  if (hookResult.sessionTitle && context.config.persistSessionTitle) {
    await context.config.persistSessionTitle(hookResult.sessionTitle);
  }

  if (
    hookResult.stdoutForModel &&
    !hookResult.suppressOutput &&
    context.attachmentCtx
  ) {
    context.attachmentCtx.pendingHookOutputs.push({
      hookEventName: HookEventName.UserPromptSubmit,
      output: hookResult.stdoutForModel,
      sourceType: 'stdout',
    });
  }

  if (hookResult.additionalContext && context.attachmentCtx) {
    context.attachmentCtx.pendingHookOutputs.push({
      hookEventName: HookEventName.UserPromptSubmit,
      output: truncateHookOutput(hookResult.additionalContext),
      sourceType: 'additionalContext',
    });
  }

  if (hookAttachmentMessages.length > 0) {
    return {
      ...result,
      messages: [...result.messages, ...hookAttachmentMessages],
    };
  }

  return result;
}

// ---------------------------------------------------------------------------
// processTextPrompt — build the standard UserMessage + attachments
// （標準の UserMessage と添付を組み立てる）
// ---------------------------------------------------------------------------

// 【補足】通常のテキストプロンプトから、モデルに送る UserMessage を 1 件作り、添付メッセージを後ろに並べる。
// 戻り値は常に shouldQuery: true（モデルに問い合わせる）。origin は human として記録される。
// 【補足】引数 imagePasteIds はこの関数内では使われていない（呼び出し側との互換のために残っていると思われる【推測】）。

function processTextPrompt(
  normalizedInput: ModelStreamUserContent,
  imageContentBlocks: readonly ModelInputContentBlock[],
  imagePasteIds: number[],
  attachmentMessages: AttachmentMessage[],
  uuid?: string,
  permissionMode?: string,
  isMeta?: boolean,
  isVisibleInTranscriptOnly?: boolean,
): ProcessInputResult {
  // Build message content
  // メッセージの内容を組み立てる
  let content: ModelStreamUserContent;

  if (typeof normalizedInput === 'string') {
    if (imageContentBlocks.length === 0) {
      // Pure text
      // テキストのみ
      content = normalizedInput;
    } else {
      // Text + images
      // テキスト＋画像（テキストブロックの後ろに画像ブロックを並べる）
      const blocks: ModelInputContentBlock[] = [
        { type: 'text', text: normalizedInput },
        ...imageContentBlocks,
      ];
      content = blocks;
    }
  } else {
    // ModelInputContentBlock[] path: append image blocks at the end
    // ModelInputContentBlock[] の経路: 画像ブロックを末尾に追加する
    content =
      imageContentBlocks.length > 0
        ? [...normalizedInput, ...imageContentBlocks]
        : normalizedInput;
  }

  const userMsg = createUserMessage(
    typeof content === 'string'
      ? content
      : content.map(modelInputToTranscriptBlock),
    {
      uuid: uuid ?? randomUUID(),
      isMeta,
      isVisibleInTranscriptOnly,
      origin: { kind: 'human' },
      permissionMode,
    },
  );

  return {
    messages: [userMsg, ...attachmentMessages],
    shouldQuery: true,
  };
}
