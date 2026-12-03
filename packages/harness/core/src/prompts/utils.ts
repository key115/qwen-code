/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { homedir, CONFIG_DIR } from '../utils/paths.js';
import { runLogger } from '../utils/runLogger.js';
import {
  readBrandEnv,
  ENV_WRITE_SYSTEM_MD,
} from '../config/brand.js';

// 【補足】このファイルの役割: prompts 層の小さなユーティリティ。環境変数の値を「ON/OFF スイッチ」
// または「ファイルパス」として解釈する resolvePathFromEnv() と、デバッグ用に組み立て済み
// system prompt をファイルへ書き出す maybeWriteSystemMd()（./system-prompt-assembler.ts の build() から呼ばれる）。

// 【補足】resolvePathFromEnv() の戻り値。
// - isSwitch: 値が '0' / 'false' / '1' / 'true' のいずれか（パスではなくスイッチ指定）
// - value: スイッチなら小文字化した値、パスなら絶対パス、未指定・解決失敗なら null
// - isDisabled: スイッチで無効（'0' / 'false'）が指定された
export type ResolvedPath = {
  isSwitch: boolean;
  value: string | null;
  isDisabled: boolean;
};

/**
 * Resolves a path or switch value from an environment variable.
 *
 * 日本語
 * 環境変数の値を、パスまたはスイッチ値として解決する。
 * 【補足】例:
 * - 未設定 / 空白のみ → { isSwitch: false, value: null }
 * - 'true' / '1'      → スイッチ ON（呼び出し側が既定パスを使う）
 * - 'false' / '0'     → スイッチ OFF（isDisabled: true）
 * - '~/out/sys.md'    → ホームディレクトリを展開した絶対パス
 * - 'out/sys.md'      → カレントディレクトリ基準の絶対パス（path.resolve）
 * ホームディレクトリが取得できない場合は警告ログを出して null 扱いにする。
 */
export function resolvePathFromEnv(envVar?: string): ResolvedPath {
  const trimmedEnvVar = envVar?.trim();
  if (!trimmedEnvVar) {
    return { isSwitch: false, value: null, isDisabled: false };
  }

  const lowerEnvVar = trimmedEnvVar.toLowerCase();
  if (['0', 'false', '1', 'true'].includes(lowerEnvVar)) {
    const isDisabled = ['0', 'false'].includes(lowerEnvVar);
    return { isSwitch: true, value: lowerEnvVar, isDisabled };
  }

  let customPath = trimmedEnvVar;
  if (customPath.startsWith('~/') || customPath === '~') {
    try {
      const home = homedir();
      if (customPath === '~') {
        customPath = home;
      } else {
        customPath = path.join(home, customPath.slice(2));
      }
    } catch (error) {
      runLogger.warn(
        `Could not resolve home directory for path: ${trimmedEnvVar}`,
        error,
      );
      return { isSwitch: false, value: null, isDisabled: false };
    }
  }

  return {
    isSwitch: false,
    value: path.resolve(customPath),
    isDisabled: false,
  };
}

/**
 * If ENV_WRITE_SYSTEM_MD is set, writes the final prompt to the specified
 * path. Debug-only: lets developers inspect the assembled system prompt on disk.
 *
 * 日本語
 * ENV_WRITE_SYSTEM_MD（既定では QWEN_WRITE_SYSTEM_MD）が設定されていれば、最終的なプロンプトを
 * 指定パスに書き出す。デバッグ専用で、開発者が組み立て済みの system prompt をディスク上で確認できる。
 * 【補足】スイッチ ON（'true' / '1'）なら CONFIG_DIR/system.md に、パス指定ならそのパスに書く。
 * renderPrompt を関数で受け取るのは、無効時に文字列連結のコストを払わないため（遅延評価）。
 * 書き込みは同期 API（writeFileSync）なので、有効時はターンごとに I/O が発生する。
 */
export function maybeWriteSystemMd(renderPrompt: () => string): void {
  const resolution = resolvePathFromEnv(
    readBrandEnv(ENV_WRITE_SYSTEM_MD),
  );
  if (!resolution.value || resolution.isDisabled) return;
  const defaultPath = path.resolve(path.join(CONFIG_DIR, 'system.md'));
  const writePath = resolution.isSwitch ? defaultPath : resolution.value;
  fs.mkdirSync(path.dirname(writePath), { recursive: true });
  fs.writeFileSync(writePath, renderPrompt());
}
