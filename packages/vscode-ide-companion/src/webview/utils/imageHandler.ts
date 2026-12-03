/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャット入力に貼り付けられた画像の保存と、ACP プロンプトへの添付を担当する
// （拡張ホスト＝Node.js 側で動くので fs などが使える。webview というディレクトリ名だがブラウザ側コードではない）。
// 全体の流れ:
// 1. webview から base64 の画像データが届く。
// 2. processImageAttachments が検証・サイズ制限をかけ、グローバル一時ディレクトリの clipboard/ にファイル保存する。
// 3. 本文末尾に `@/path/to/clipboard-xxx.png` 形式の参照を付け足す（CLI の @ファイル参照と同じ書式）。
// 4. buildPromptBlocks が ACP の ContentBlock 配列（テキスト + resource_link）を作り、CLI に送る。
// 主な呼び出し元: webview/handlers/SessionMessageHandler.ts（processImageAttachments / buildPromptBlocks）、
// webview/providers/WebViewProvider.ts（createImagePathResolver で画像パスを webview 用 URI に変換）。

import { logger } from '../../utils/logger.js';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type { ContentBlock } from '@agentclientprotocol/sdk';
import { Storage } from '@qwen-code/qwen-code-core';
import type {
  ImageAttachment,
  SavedImageAttachment,
} from '../../utils/imageSupport.js';
import {
  MAX_IMAGE_SIZE,
  MAX_TOTAL_IMAGE_SIZE,
  getImageExtensionForMimeType,
  escapePath,
  normalizeImageAttachment,
} from '../../utils/imageSupport.js';

// ---------- Clipboard image storage ----------
// ---------- クリップボード画像の保存 ----------

const CLIPBOARD_DIR_NAME = 'clipboard';
// 【補足】clipboard/ に残しておく画像の最大枚数。これを超えると古い順に削除する（ディスクを圧迫しないため）。
const DEFAULT_MAX_IMAGES = 100;

function getClipboardImageDir(): string {
  return path.join(Storage.getGlobalTempDir(), CLIPBOARD_DIR_NAME);
}

async function saveImageBufferToClipboardDir(
  buffer: Buffer,
  fileName: string,
): Promise<string> {
  const dir = getClipboardImageDir();
  await fsp.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, fileName);
  await fsp.writeFile(filePath, buffer);
  return filePath;
}

// 【補足】clipboard/ 内の 'clipboard-' で始まるファイルを更新時刻（mtime）の新しい順に並べ、
// maxImages 枚を超えた古いものを削除する。保存のたびに saveImageToFile から呼ばれる。
async function pruneClipboardImages(
  maxImages: number = DEFAULT_MAX_IMAGES,
): Promise<void> {
  try {
    const dir = getClipboardImageDir();
    const files = await fsp.readdir(dir);
    const imageFiles: Array<{ filePath: string; mtimeMs: number }> = [];

    for (const file of files) {
      if (file.startsWith('clipboard-')) {
        const filePath = path.join(dir, file);
        const stats = await fsp.stat(filePath);
        imageFiles.push({ filePath, mtimeMs: stats.mtimeMs });
      }
    }

    if (imageFiles.length > maxImages) {
      imageFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const { filePath } of imageFiles.slice(maxImages)) {
        await fsp.unlink(filePath);
      }
    }
  } catch {
    // Ignore errors in cleanup — directory may not exist yet
    // 後片付けのエラーは無視する（ディレクトリがまだ存在しない可能性がある）
  }
}

// ---------- Image saving & processing ----------
// ---------- 画像の保存と処理 ----------

// 【補足】本文の後ろに画像参照（`@パス` をスペース区切り）を空行を挟んで付け足す。本文が空なら参照だけを返す。
export function appendImageReferences(
  text: string,
  imageReferences: string[],
): string {
  if (imageReferences.length === 0) {
    return text;
  }
  const imageText = imageReferences.join(' ');
  if (!text.trim()) {
    return imageText;
  }
  return `${text}\n\n${imageText}`;
}

// 【補足】base64 の画像データをデコードして clipboard/ にファイル保存し、保存先パスを返す（失敗時は null）。
// `data:image/png;base64,...` 形式のデータ URL なら接頭辞を取り除いてからデコードする。
// ファイル名は `clipboard-<時刻>-<UUID><拡張子>` にして衝突を避ける。
export async function saveImageToFile(
  base64Data: string,
  mimeType: string,
): Promise<string | null> {
  try {
    let pureBase64 = base64Data;
    const dataUrlMatch = base64Data.match(/^data:[^;]+;base64,(.+)$/);
    if (dataUrlMatch) {
      pureBase64 = dataUrlMatch[1];
    }

    const buffer = Buffer.from(pureBase64, 'base64');
    const timestamp = Date.now();
    const ext = getImageExtensionForMimeType(mimeType);
    const fileName = `clipboard-${timestamp}-${randomUUID()}${ext}`;

    const filePath = await saveImageBufferToClipboardDir(buffer, fileName);
    await pruneClipboardImages();
    return filePath;
  } catch (error) {
    logger.error('[ImageHandler] Failed to save image:', error);
    return null;
  }
}

// 【補足】送信メッセージに付いた画像添付を処理する。
// - 1 枚ごとの上限 MAX_IMAGE_SIZE と、全体の上限 MAX_TOTAL_IMAGE_SIZE（remainingBytes で残量を管理）を両方守る。
// - 不正な添付（normalizeImageAttachment が null を返す）や保存失敗はログを出してスキップする。
// 戻り値:
// - formattedText: CLI に送るテキスト（画像参照付き）
// - displayText: 画面表示用テキスト（現状は formattedText と同じ内容）
// - savedImageCount: 保存できた画像の枚数
// - promptImages: buildPromptBlocks に渡す保存済み画像の情報
export async function processImageAttachments(
  text: string,
  attachments?: ImageAttachment[],
): Promise<{
  formattedText: string;
  displayText: string;
  savedImageCount: number;
  promptImages: SavedImageAttachment[];
}> {
  let formattedText = text;
  let displayText = text;
  let savedImageCount = 0;
  let remainingBytes = MAX_TOTAL_IMAGE_SIZE;
  const promptImages: SavedImageAttachment[] = [];

  if (attachments && attachments.length > 0) {
    const imageReferences: string[] = [];

    for (const attachment of attachments) {
      const normalizedAttachment = normalizeImageAttachment(attachment, {
        maxBytes: Math.min(MAX_IMAGE_SIZE, remainingBytes),
      });
      if (!normalizedAttachment) {
        logger.warn(
          '[ImageHandler] Rejected invalid image attachment:',
          attachment.name,
        );
        continue;
      }

      const imagePath = await saveImageToFile(
        normalizedAttachment.data,
        normalizedAttachment.type,
      );
      if (imagePath) {
        imageReferences.push(`@${escapePath(imagePath)}`);
        promptImages.push({
          path: imagePath,
          name: normalizedAttachment.name,
          mimeType: normalizedAttachment.type,
        });
        remainingBytes -= normalizedAttachment.size;
        savedImageCount += 1;
      } else {
        logger.warn('[ImageHandler] Failed to save image:', attachment.name);
      }
    }

    if (imageReferences.length > 0) {
      formattedText = appendImageReferences(formattedText, imageReferences);
      displayText = appendImageReferences(displayText, imageReferences);
    }
  }

  return { formattedText, displayText, savedImageCount, promptImages };
}

// ---------- ACP prompt builder ----------
// ---------- ACP プロンプトの組み立て ----------

// 【補足】ACP（Agent Client Protocol）の session/prompt に渡す ContentBlock 配列を作る。
// テキストがある（または画像が無い）ときは text ブロックを 1 つ入れ、各画像は file:// URI の resource_link として添付する。
// 画像だけでテキストが空なら、空の text ブロックは入れない。
export function buildPromptBlocks(
  text: string,
  images: SavedImageAttachment[] = [],
): ContentBlock[] {
  const blocks: ContentBlock[] = [];

  if (text || images.length === 0) {
    blocks.push({ type: 'text', text });
  }

  for (const image of images) {
    blocks.push({
      type: 'resource_link',
      name: image.name,
      mimeType: image.mimeType,
      uri: pathToFileURL(toFileUrlPath(image.path)).href,
    });
  }

  return blocks;
}

// 【補足】Windows 以外の OS で 'C:\\foo\\a.png' のような Windows 形式パスが来た場合に、
// pathToFileURL が正しい file URL を作れるよう '/C:/foo/a.png' に変換する（主にテストや WSL 環境向け【推測】）。
function toFileUrlPath(imagePath: string): string {
  if (process.platform !== 'win32' && /^[a-zA-Z]:[\\/]/.test(imagePath)) {
    return `/${imagePath.replace(/\\/g, '/')}`;
  }
  return imagePath;
}

// ---------- Image path resolution ----------
// ---------- 画像パスの解決 ----------

// 【補足】会話ログに出てくる画像パスを、webview の <img src> で表示できる URI に変換する。
// セキュリティのため、ワークスペースのルートかグローバル一時ディレクトリ配下にあり、実在するファイルだけを許可する。
// 許可されないものは src: null（表示しない）。
// 手順:
// 1. 相対パスなら最初のワークスペースルートを基準に絶対パス化し、normalize で '..' などを解消する。
// 2. 許可ルートと一致するか、`ルート + 区切り文字` で始まるかを確認する
//    （区切り文字まで含めて比べるので '/work' が '/workspace-other' に誤一致しない）。
// 3. 実在確認後、toWebviewUri（VS Code の webview.asWebviewUri）で URI に変換する。
// existsSync や toWebviewUri を引数で受け取るのはテストで差し替えるため（依存性注入）。
export function resolveImagePathsForWebview({
  paths,
  workspaceRoots,
  globalTempDir,
  existsSync,
  toWebviewUri,
}: {
  paths: string[];
  workspaceRoots: string[];
  globalTempDir: string;
  existsSync: (path: string) => boolean;
  toWebviewUri: (path: string) => string;
}): Array<{ path: string; src: string | null }> {
  const allowedRoots = [...workspaceRoots, globalTempDir].filter(Boolean);
  const root = workspaceRoots[0];

  return paths.map((imagePath) => {
    if (!imagePath || typeof imagePath !== 'string') {
      return { path: imagePath, src: null };
    }

    const resolvedPath = path.isAbsolute(imagePath)
      ? path.normalize(imagePath)
      : root
        ? path.normalize(path.resolve(root, imagePath))
        : null;

    if (!resolvedPath) {
      return { path: imagePath, src: null };
    }

    const isAllowed = allowedRoots.some((allowedRoot) => {
      const normalizedRoot = path.normalize(allowedRoot);
      return (
        resolvedPath === normalizedRoot ||
        resolvedPath.startsWith(normalizedRoot + path.sep)
      );
    });

    if (!isAllowed || !existsSync(resolvedPath)) {
      return { path: imagePath, src: null };
    }

    return { path: imagePath, src: toWebviewUri(resolvedPath) };
  });
}

// 【補足】ワークスペースルートと URI 変換関数を閉じ込めた（クロージャ）解決関数を作るファクトリ。
// 実運用の依存（Storage.getGlobalTempDir() と fs.existsSync）をここで注入する。
export function createImagePathResolver({
  workspaceRoots,
  toWebviewUri,
}: {
  workspaceRoots: string[];
  toWebviewUri: (filePath: string) => string;
}) {
  return function resolveImagePaths(
    paths: string[],
  ): Array<{ path: string; src: string | null }> {
    return resolveImagePathsForWebview({
      paths,
      workspaceRoots,
      globalTempDir: Storage.getGlobalTempDir(),
      existsSync: fs.existsSync,
      toWebviewUri,
    });
  };
}
