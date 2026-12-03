/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback } from 'react';
import { useStdout } from 'ink';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  type Config,
  type PastedContent,
  isVisionSupportedModel,
  runLogger,
  escapePath,
  preparePastedImage,
} from '@qwen-code/core';
import {
  clipboardHasImage,
  readClipboardText,
} from '../utils/clipboardUtils.js';
import { startClipboardImageCapture } from '../utils/clipboardImageCapture.js';
import { escapeAtSymbols } from '../utils/atMentionUtils.js';
import { useSettings } from '../contexts/SettingsContext.js';
import { useModel } from '../contexts/ConfigContext.js';
import { useUIActions } from '../contexts/UIActionsContext.js';
import { useUIState } from '../contexts/UIStateContext.js';
import type { TextBuffer } from '../components/shared/text-buffer.js';
import {
  appEvents,
  AppEvent,
  TransientMessageType,
} from '../../utils/events.js';

// 【補足】このファイルの役割: 入力欄での貼り付け（Ctrl+V 等）と、画像ファイルのドラッグ＆ドロップを処理する。
// - 呼び出し元: packages/harness/cli/src/ui/components/InputPrompt.tsx（useClipboardPaste() の戻り値を貼り付けキーに割り当て、
//   ドロップされたパスは insertPastedImageFilePaths() で処理）。
// - 画像は入力欄に `[Image #N]` という目印（プレースホルダー）だけを即座に入れ、実際の画像の取得・保存・デコード・縮小は
//   バックグラウンドで進める。これにより重い画像処理の間も入力を続けられる。
// - 送信時（submit）には、まだ終わっていない準備処理の完了を待ってから LLM へ画像を送る。

// 【補足】imageOnly: 画像だけを貼り付ける（テキストは扱わない）。silentIfNoImage: 画像がなくても警告を出さない。
export interface UseClipboardPasteParams {
  buffer: TextBuffer;
  config: Config;
}

export interface ClipboardPasteOptions {
  imageOnly?: boolean;
  silentIfNoImage?: boolean;
}

function getClipboardPasteUnavailableMessage(): string {
  if (process.platform === 'linux') {
    return 'Clipboard paste unavailable. On Linux install wl-clipboard, xclip, or xsel.';
  }
  return 'Clipboard paste unavailable.';
}

// 【補足】「準備が後回しになっている」画像。`A & B` は交差型（intersection type）で、PastedContent の全項目に加えて
// type が 'image' 固定で preparationId を必ず持つ型になる。preparationId は準備処理ごとの一意な ID で、
// 古い準備結果が新しい貼り付けを上書きしないよう、text-buffer.ts の resolveImagePaste 処理で ID が一致する場合だけ結果を反映する。
type DeferredPastedImage = PastedContent & {
  type: 'image';
  preparationId: string;
};

function createDeferredPastedImage(
  id: number,
  imagePath: string,
): DeferredPastedImage {
  return {
    id,
    type: 'image',
    content: '',
    filename: path.basename(imagePath),
    sourcePath: imagePath,
    preparationId: randomUUID(),
  };
}

// 【補足】クリップボードからの画像はまだファイルとして保存されていないので、sourcePath なしで作る
// （保存後に startClipboardImageCapture() の結果で置き換えられる）。
function createPendingClipboardImage(id: number): DeferredPastedImage {
  return {
    id,
    type: 'image',
    content: '',
    filename: 'Pasted image',
    preparationId: randomUUID(),
  };
}

/**
 * Speculatively prepare a deferred image while the user continues typing.
 * Submit-time materialization remains the authoritative fallback on failure.
 */
// ユーザーが入力を続けている間に、処理を遅らせている画像を先行して準備する。
// 先行処理が失敗した場合は、送信時に画像を実体化する処理が最終的な手段となる。
function startPastedImagePrewarm(
  buffer: TextBuffer,
  image: DeferredPastedImage,
): void {
  void preparePastedImage(image)
    .then((prepared) => {
      buffer.resolveImagePaste(image.id, image.preparationId, prepared);
    })
    .catch((error) => {
      runLogger.debug(
        `[clipboard] background image preparation failed for ${image.sourcePath}`,
        error,
      );
    });
}

/**
 * Consumes dragged/pasted image file paths in place. Each image path is attached
 * to an inline `[Image #N]` placeholder immediately; pixel decoding and API
 * media-limit normalization starts in the background. Non-image paths in the
 * same paste keep the @-mention rewrite behavior.
 */
// ドラッグまたは貼り付けられた画像のファイルパスをその場で処理する。
// 各パスを直ちにインラインの [Image #N] プレースホルダーに結び付け、画素のデコードと API のメディア制限に合わせた調整をバックグラウンドで開始する。
// 同時に貼り付けた画像以外のパスは従来どおり @ メンションに書き換える。
export function insertPastedImageFilePaths(
  buffer: TextBuffer,
  imagePaths: string[],
  otherPaths: string[],
): void {
  const imagePasteIds = buffer.reserveImagePasteIds(imagePaths.length);

  for (const [index, imagePath] of imagePaths.entries()) {
    const id = imagePasteIds[index];
    const pastedContent = createDeferredPastedImage(id, imagePath);
    buffer.addImagePaste(id, pastedContent);
    buffer.insert(`[Image #${id}] `);
    startPastedImagePrewarm(buffer, pastedContent);
  }
  for (const otherPath of otherPaths) {
    buffer.insert(`@${escapePath(otherPath)} `);
  }
}

/**
 * Owns the clipboard paste flow:
 *   1. Image paste registers an `[Image #N]` placeholder immediately.
 *   2. General paste first checks for an image, then falls back to OSC52/text
 *      paste.
 *   3. Clipboard capture, disk persistence, and decode/resize continue in the
 *      background; submit awaits the same capture task when necessary.
 *
 * Side effect: dismisses the shortcuts-help overlay if visible.
 */
// クリップボードからの貼り付けを管理する。
// ①画像の貼り付けでは直ちに [Image #N] プレースホルダーを登録する。
// ②通常の貼り付けはまず画像の有無を確認し、なければ OSC52 またはテキストとして貼り付ける。
// ③クリップボードからの取得、ディスクへの保存、デコードやサイズ変更はバックグラウンドで続け、必要なときは送信時に同じ取得タスクの完了を待つ。
// ショートカットのヘルプが表示中なら閉じる。
export function useClipboardPaste({
  buffer,
  config,
}: UseClipboardPasteParams): (
  options?: ClipboardPasteOptions,
) => Promise<void> {
  const { stdout } = useStdout();
  const { merged: settings } = useSettings();
  const { setShortcutsHelpVisible } = useUIActions();
  const { shortcutsHelpVisible, currentModel } = useUIState();
  const listed = useModel(config, currentModel);

  return useCallback(
    async (options: ClipboardPasteOptions = {}) => {
      if (shortcutsHelpVisible) {
        setShortcutsHelpVisible(false);
      }
      try {
        const pasteImage = () => {
          // Gate: reject image paste when the current model lacks vision support.
          // When model is not yet determined (empty string), allow the paste
          // through — consistent with read-file.ts visionGateOrNull behaviour.
          // 現在のモデルが画像入力に対応していなければ、画像の貼り付けを拒否する。
          // モデルがまだ決まっていない場合（空文字列）は、read-file.ts の visionGateOrNull と同じく貼り付けを許可する。
          if (currentModel && !isVisionSupportedModel(listed)) {
            appEvents.emit(AppEvent.TransientMessage, {
              message:
                'The current model does not support image input. Please switch to a vision-capable model.',
              type: TransientMessageType.Warning,
            });
            return;
          }

          const id = buffer.reserveImagePasteIds(1)[0];
          const pendingImage = createPendingClipboardImage(id);
          buffer.addImagePaste(id, pendingImage);
          buffer.insert(`[Image #${id}]`);

          void startClipboardImageCapture(pendingImage, config.getTargetDir())
            .then((capturedImage) => {
              buffer.resolveImagePaste(
                id,
                pendingImage.preparationId,
                capturedImage,
              );
              startPastedImagePrewarm(buffer, capturedImage);
            })
            .catch((error) => {
              runLogger.debug(
                '[clipboard] background image capture failed',
                error,
              );
              appEvents.emit(AppEvent.TransientMessage, {
                message:
                  'Failed to read clipboard image. Delete the image placeholder and paste again.',
                type: TransientMessageType.Warning,
              });
            });
        };

        if (options.imageOnly) {
          if (await clipboardHasImage()) {
            pasteImage();
          } else if (!options.silentIfNoImage) {
            appEvents.emit(AppEvent.TransientMessage, {
              message: 'Failed to read clipboard image.',
              type: TransientMessageType.Warning,
            });
          }
          return;
        }

        if (await clipboardHasImage()) {
          pasteImage();
          return;
        }

        // 【補足】OSC52 はターミナルの制御シーケンスで、`ESC ] 52 ; c ; ? BEL` を出力すると、ターミナル自身に
        // クリップボードの内容を問い合わせる。SSH 越しなどでローカルのクリップボードコマンドが使えない環境向けの実験的機能。
        // 応答（Base64 で符号化された内容）はキー入力として届き、contexts/KeypressContext.tsx で解析されて貼り付けとして扱われる。
        if (settings.experimental?.useOSC52Paste) {
          stdout.write('\x1b]52;c;?\x07');
        } else {
          const textToInsert = await readClipboardText();
          if (textToInsert === null) {
            appEvents.emit(AppEvent.TransientMessage, {
              message: getClipboardPasteUnavailableMessage(),
              type: TransientMessageType.Warning,
            });
            return;
          }
          // 【補足】設定で有効なら、貼り付けたテキスト内の @ をエスケープし、ファイル参照（@メンション）として誤解釈されないようにする。
          const escapedText = settings.ui?.escapePastedAtSymbols
            ? escapeAtSymbols(textToInsert)
            : textToInsert;
          buffer.insert(escapedText, { paste: true });
        }
      } catch (error) {
        runLogger.error('Error handling paste:', error);
        appEvents.emit(AppEvent.TransientMessage, {
          message: getClipboardPasteUnavailableMessage(),
          type: TransientMessageType.Warning,
        });
      }
    },
    [
      buffer,
      config,
      stdout,
      settings,
      currentModel,
      listed,
      shortcutsHelpVisible,
      setShortcutsHelpVisible,
    ],
  );
}
