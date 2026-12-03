/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';

// 【補足】このファイルの役割: 「成果物（artifact）」としてユーザーに見せる対象になり得る
// ファイルを拡張子で判定し、その MIME タイプを返す。成果物とは、エージェントが作成・編集・
// 提示したファイルを SDK/アプリ側（リモート UI 等）へ一覧として配信する仕組みの単位。
// 呼び出し元: artifactReferenceResolver.ts（ArtifactReferenceResolver.localCandidateFromHref()
// と resolveCandidate()）。ここにない拡張子のファイル（例: .ts のソースコード）は
// 自動検出の対象外になる。

/**
 * CLI artifact eligibility policy for automatic discovery. Explicit
 * present_files calls carry an authoritative delivery intent and may register
 * other regular files with an unspecified MIME type.
 */
// CLI が成果物を自動検出する際の対象判定。
// 明示的な present_files 呼び出しは受け渡すファイルの確定指定なので、
// MIME タイプが未指定の通常ファイルも登録できる。
const DISCOVERABLE_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.html': 'text/html',
  '.doc': 'application/msword',
  '.docx':
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx':
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx':
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

// 【補足】拡張子を小文字化して表を引く。表にない拡張子は undefined（＝自動検出の対象外）。
export function artifactMimeForPath(pathname: string): string | undefined {
  return DISCOVERABLE_MIME_BY_EXTENSION[
    path.extname(pathname).toLowerCase()
  ];
}
