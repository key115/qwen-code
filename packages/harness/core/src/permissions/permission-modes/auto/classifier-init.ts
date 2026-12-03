/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import stripJsonComments from 'strip-json-comments';
import { stripBOM } from '../../../utils/stripBom.js';
import { Storage } from '../../../config/storage.js';
import type { AutoModeUserConfig } from './classifier.js';

// 【補足】このファイルの役割: ユーザーのグローバル設定ファイル（settings.json）から
// `autoMode` ブロック（allow / soft_deny / hard_deny / environment のルール文字列配列）を読み込む。
// config/config.ts から hasAutoModeBlock() / readGlobalAutoModeUserConfig() として呼ばれ、
// 読み込んだ規則は auto モード分類器のプロンプト（classifier-prompt.ts）に差し込まれる。

// 【補足】型ガード。設定値が「文字列だけの配列」のときだけ採用するために使う。
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

// 【補足】settings.json のうち autoMode 部分だけを表す型。値は信頼できないので unknown で受け、
// 上の isStringArray で検証してから使う。
interface AutoModeSettingsFragment {
  autoMode?: {
    allow?: unknown;
    soft_deny?: unknown;
    hard_deny?: unknown;
    environment?: unknown;
  };
}

// 【補足】処理の流れ:
// 1. ファイルが無ければ undefined。
// 2. BOM と JSON コメント（JSONC 形式の // や /* */）を取り除いてから JSON.parse する。
// 3. 4 つのキーのうち、文字列配列として正しいものだけを out に詰める。
// 4. 1 つも無ければ undefined。読み込み・パース失敗も undefined（設定ミスで落ちないように握りつぶす）。
function readAutoModeFromFile(
  filePath: string,
): AutoModeUserConfig | undefined {
  try {
    if (!fs.existsSync(filePath)) return undefined;
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(
      stripJsonComments(stripBOM(raw)),
    ) as AutoModeSettingsFragment;
    const block = parsed?.autoMode;
    if (!block || typeof block !== 'object') return undefined;
    const out: AutoModeUserConfig = {};
    if (isStringArray(block.allow)) out.allow = block.allow;
    if (isStringArray(block.soft_deny)) out.soft_deny = block.soft_deny;
    if (isStringArray(block.hard_deny)) out.hard_deny = block.hard_deny;
    if (isStringArray(block.environment)) out.environment = block.environment;
    return Object.keys(out).length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 用户全局 settings 的 autoMode 规则；每次判定实时读。
 * workspace 文件一律忽略：它们可能随 checkout 进入仓库。
 *
 * 日本語
 * ユーザーのグローバル settings にある autoMode ルール。判定のたびにその場で読み込む（キャッシュしない）。
 * ワークスペース（プロジェクト）側の設定ファイルは常に無視する。それらはリポジトリを
 * チェックアウトしただけで入り込む可能性があるため（第三者が許可ルールを仕込めてしまうのを防ぐ）。
 *
 * 【補足】hasAutoModeBlock は、指定パスのファイルに有効な autoMode ブロックがあるかだけを返す。
 * config.ts ではこれを使って、各設定ファイルに autoMode が書かれているかを調べている。
 */
export function hasAutoModeBlock(filePath: string): boolean {
  return readAutoModeFromFile(filePath) !== undefined;
}

// 【補足】グローバル設定（Storage.getGlobalSettingsPath() で得る ~/.qwen/settings.json 相当）だけを読む。
export function readGlobalAutoModeUserConfig(): AutoModeUserConfig | undefined {
  return readAutoModeFromFile(Storage.getGlobalSettingsPath());
}
