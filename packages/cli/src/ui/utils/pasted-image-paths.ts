/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { fileUriToLocalPath, isFileUri, isUncPath } from './file-uri.js';

// 【補足】このファイルの役割: ペーストされたテキストが「画像ファイルのパス（の並び）」かどうかを判定する。
// 判定結果を使って、入力欄はパス文字列の代わりに画像の添付チップを作る。
// 呼び出し元: ui/components/InputPrompt.tsx（Ink 版）と ui/opentui/input-prompt.tsx（OpenTUI 版）。
// file:// URI や UNC パスの扱いは ./file-uri.ts に委譲している。

// 【補足】画像とみなす拡張子（大文字小文字を区別しない）。
const PASTED_IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp|bmp)$/i;

/**
 * Classify a pasted blob as image-file-path(s).
 *
 * Some terminals and clipboard helpers handle an image paste by injecting the
 * saved file path as text (optionally prefixed with `@`, shell-escaped, or
 * space/newline-separated for multiple files) instead of routing through our
 * own Ctrl+V handler. Recognizing those lets Cmd+V (terminal-driven) converge
 * on the same attachment UX as Ctrl+V. Mirrors Claude Code's usePasteHandler:
 * split on newlines and on spaces that precede an absolute path (spaces inside
 * a path are shell-escaped), then normalize each token.
 *
 * 日本語
 * ペーストされたテキストのかたまりを、画像ファイルのパスかどうかで分類する。
 *
 * 一部の端末やクリップボード補助ツールは、画像の貼り付けを Qwen Code 自身の Ctrl+V ハンドラー経由にせず、
 * 保存したファイルのパスをテキストとして流し込む（先頭に `@` が付いたり、シェル用にエスケープされたり、
 * 複数ファイルなら空白・改行区切りになったりする）。これを認識することで、Cmd+V（端末側の貼り付け）でも
 * Ctrl+V と同じ添付の操作感にそろえられる。Claude Code の usePasteHandler に倣い、改行と「絶対パスの
 * 直前にある空白」で分割し（パス内の空白はシェルエスケープされている）、各トークンを正規化する。
 * 【補足】例: `@/tmp/a.png /tmp/b\ c.jpg` → imagePaths=['/tmp/a.png', '/tmp/b c.jpg']、allImages=true。
 * `see /tmp/a.png` → 'see' が画像でないので allImages=false（imagePaths は ['/tmp/a.png']）。
 * 【補足】ファイルの存在確認（stat）はここでは行わず、呼び出し側で行う。
 *
 * @returns `imagePaths` (normalized tokens with an image extension) and
 *   `allImages` (true only when every token is such a path), so the caller can
 *   promote a pure image-path paste without swallowing mixed text.
 *   （`imagePaths` は画像の拡張子を持つ正規化済みトークン、`allImages` はすべてのトークンが
 *   そうしたパスのときだけ true。これにより呼び出し側は、画像パスだけの貼り付けを添付に昇格させつつ、
 *   テキストが混ざった貼り付けを飲み込まずに済む）
 */
export function classifyPastedImagePaths(pasted: string): {
  imagePaths: string[];
  allImages: boolean;
} {
  // 【補足】分割規則: 「空白 + （@ 付きの）/ で始まる POSIX 絶対パス、または C:\ 形式の Windows パス」の
  // 直前の空白で区切り、さらに改行で区切る。先読み `(?=...)` を使うので区切り先の文字は消えない。
  const tokens = pasted
    .split(/ (?=@?\/|@?[A-Za-z]:\\)/)
    .flatMap((part) => part.split('\n'))
    .map((token) => token.trim())
    .filter(Boolean);
  const imagePaths: string[] = [];
  let allImages = tokens.length > 0;
  for (const token of tokens) {
    let normalized = token
      .replace(/^@/, '') // strip the `@` reference prefix （`@` 参照の接頭辞を除去）
      .replace(/^["']|["']$/g, '') // strip surrounding quotes （前後の引用符を除去）
      .replace(/\\ /g, ' '); // unescape shell-escaped spaces （シェルエスケープされた空白を戻す）
    if (isFileUri(normalized)) {
      // A terminal or helper may inject the uri-list form of a copied file.
      // 端末や補助ツールが、コピーしたファイルを uri-list 形式（file://...）で流し込むことがある。
      const localPath = fileUriToLocalPath(normalized);
      if (localPath === null) {
        // A remote host or no local path on this platform: nothing to stat.
        // リモートホストのもの、またはこのプラットフォームでローカルパスにならない: stat する対象が無い。
        allImages = false;
        continue;
      }
      normalized = localPath;
    } else if (isUncPath(normalized)) {
      // fs.stat on a UNC share authenticates to its host (Windows SMB).
      // UNC 共有（\\server\share）への fs.stat はそのホストへの認証を伴う（Windows SMB）。
      // 【補足】ペーストしただけで外部ホストへ認証情報（NTLM ハッシュ等）が送られる危険を避けるため、
      // UNC パスは画像として扱わない。
      allImages = false;
      continue;
    }
    if (PASTED_IMAGE_EXTENSIONS.test(normalized)) {
      imagePaths.push(normalized);
    } else {
      allImages = false;
    }
  }
  return { imagePaths, allImages };
}
