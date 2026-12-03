/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  isLiveLanguage,
  liveMessage,
  type LiveLanguage,
} from './i18n/messages.js';

// 【補足】このファイルの役割: Live の UI 言語（'en' | 'zh-CN'）設定の解決と永続化。
// - resolveLiveLanguage(): config.json の language 値を検証して LiveLanguage に変換する。
//   呼び出し元は packages/qwen-live/src/config.ts の loadConfig()。
// - persistLanguagePreference(): Host（UI）から言語変更要求が来たとき、<dataDir>/config.json の
//   language だけを書き換えて保存する。呼び出し元は packages/qwen-live/src/daemon.ts の
//   onLanguageAction ハンドラ（Host の host.language_action メッセージ経由）。
// - テスト: packages/qwen-live/src/language-preferences.test.ts

// 【補足】未指定（undefined）なら既定の 'en'。不正な値は黙って既定にせず例外にする
// （設定ミスに気付けるようにするため）。例外メッセージは liveMessage() でエンコードされた
// キー付き文字列なので、表示側で displayLiveMessage() により各言語へ翻訳される。
export function resolveLiveLanguage(value: unknown): LiveLanguage {
  if (value === undefined) return 'en';
  if (!isLiveLanguage(value)) throw new Error(liveMessage('language.invalid'));
  return value;
}

// 【補足】言語設定を config.json に安全に書き込む。手順:
// 1. value を検証（不正なら例外）。
// 2. 既存の config.json を読み、先頭の BOM（﻿）を除去して JSON として解析（無ければ空オブジェクト）。
//    オブジェクト以外（配列・null 等）なら壊れた設定として例外にし、上書きしない。
// 3. 既存の内容を残したまま language だけを差し替えた JSON を、ランダム名の一時ファイルへ書く。
//    'wx' フラグは「既に存在すれば失敗」（排他作成）、0o600 は所有者のみ読み書き可
//    （config.json には API キーが含まれるため）。fsync でディスクへ確実に書き出す。
// 4. renameSync で一時ファイルを config.json に置き換える（同一ディレクトリ内の rename はアトミックなので、
//    途中でクラッシュしても中途半端な config.json が残らない）。
// 5. finally で一時ファイルを削除する。rename 成功時は既に存在しないので unlink の失敗は無視する。
export function persistLanguagePreference(
  dataDir: string,
  value: unknown,
): LiveLanguage {
  if (!isLiveLanguage(value)) throw new Error(liveMessage('language.invalid'));
  const language = value;
  const path = join(dataDir, 'config.json');
  const content: unknown = existsSync(path)
    ? JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/u, ''))
    : {};
  if (!content || typeof content !== 'object' || Array.isArray(content))
    throw new Error(liveMessage('language.configInvalid'));
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(
        fd,
        `${JSON.stringify({ ...content, language }, null, 2)}\n`,
      );
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } finally {
    try {
      unlinkSync(temporary);
    } catch {
      /* Rename consumed the temporary file. */
      // （訳）rename によって一時ファイルは既に消費（移動）済み。
    }
  }
  return language;
}
