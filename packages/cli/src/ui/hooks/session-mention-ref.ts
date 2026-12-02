/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `@session:<UUID または タイトル>` 形式の「セッション参照」を
// 組み立て・解析するユーティリティ。過去のセッションを入力で参照するために使う。
// 主な呼び出し元: ui/hooks/atCommandProcessor.ts（parseSessionRef で解析）、
// ui/hooks/session-completion.ts（buildSessionRef で補完値を生成）。

import { unescapeShellSpecials } from '@qwen-code/qwen-code-core';

export const SESSION_MENTION_PREFIX = 'session:';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// 【補足】id か title のどちらか一方だけが入る（UUID 形式なら id、それ以外は title として扱う）。
export interface SessionRef {
  id?: string;
  title?: string;
}

export function isSessionId(value: string): boolean {
  return UUID_RE.test(value.trim());
}

export function parseSessionRef(pathName: string): SessionRef | null {
  if (!pathName.startsWith(SESSION_MENTION_PREFIX)) return null;
  // parseAllAtCommands has already unescaped POSIX tokens. On Windows,
  // unescapePath preserves backslashes because they are path separators, so
  // session mentions need the shared shell-special unescaper here instead.
  // parseAllAtCommands が POSIX のトークンはすでにアンエスケープ済み。Windows では
  // unescapePath がバックスラッシュをパス区切りとして残すため、セッション参照では
  // ここで共通のシェル特殊文字アンエスケープ関数を使う必要がある。
  // 【補足】戻り値: プレフィックス不一致または中身が空なら null。
  const rawRemainder = pathName.slice(SESSION_MENTION_PREFIX.length).trim();
  const remainder =
    process.platform === 'win32'
      ? unescapeShellSpecials(rawRemainder)
      : rawRemainder;
  if (remainder.length === 0) return null;
  return isSessionId(remainder) ? { id: remainder } : { title: remainder };
}

export function buildSessionRef(idOrTitle: string): string {
  return `${SESSION_MENTION_PREFIX}${idOrTitle}`;
}
