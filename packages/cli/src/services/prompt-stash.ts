/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 入力欄に書きかけのプロンプトを「退避（stash）」してファイルに保存し、
// 次回 CLI 起動時に入力欄へ復元する仕組み。保存先はプロジェクトごとのディレクトリ
// （Storage.getProjectDir()、通常 ~/.qwen/projects/<プロジェクト>/ 配下【推測】）の prompt-stash.json。
// 呼び出し元:
//   - packages/cli/src/ui/components/InputPrompt.tsx: Ctrl+S（SHOW_MORE_LINES）で savePromptStash()、送信時に clearPromptStash()
//   - packages/cli/src/ui/AppContainer.tsx: 起動時に restorePromptStash() で入力欄へ復元
// 失敗しても CLI の動作を止めないよう、すべての関数が例外を投げずに真偽値や null を返す設計。

import * as fs from 'node:fs';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';

const PROMPT_STASH_FILE = 'prompt-stash.json';

// 【補足】保存ファイルの JSON 形式。`version: 1` はリテラル型で「値が 1 であること」まで型で表す
// （将来形式を変えたときに古いファイルを見分けるため）。
interface PromptStashData {
  version: 1;
  text: string;
}

function getPromptStashPath(targetDir: string): string {
  return path.join(new Storage(targetDir).getProjectDir(), PROMPT_STASH_FILE);
}

export function savePromptStash(targetDir: string, text: string): boolean {
  try {
    const filePath = getPromptStashPath(targetDir);
    // 【補足】プロンプトには機密情報が含まれうるので、ディレクトリは 0700、ファイルは 0600（所有者のみ読み書き）にする。
    // atomicWriteFileSync は一時ファイルに書いてからリネームする原子的書き込みで、途中で落ちても壊れたファイルを残さない。
    // noFollow: true はシンボリックリンク経由で別ファイルを上書きされる攻撃を防ぐ。
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const data: PromptStashData = { version: 1, text };
    atomicWriteFileSync(filePath, JSON.stringify(data), {
      mode: 0o600,
      forceMode: true,
      noFollow: true,
    });
    return true;
  } catch {
    return false;
  }
}

export function loadPromptStash(targetDir: string): string | null {
  try {
    const raw = fs.readFileSync(getPromptStashPath(targetDir), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    // 【補足】JSON.parse の結果は信用できないので unknown で受け、実行時チェックで形式を確認してから使う
    // （TypeScript の型注釈は実行時には検証されないため。`as` は型の主張でありキャストのような変換はしない）。
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      (parsed as Partial<PromptStashData>).version === 1 &&
      typeof (parsed as Partial<PromptStashData>).text === 'string'
    ) {
      return (parsed as PromptStashData).text;
    }
  } catch {
    // A missing or malformed stash must never prevent CLI startup.
    // 退避ファイルが無い・壊れている場合でも、CLI の起動を妨げてはならない。
  }
  return null;
}

// 【補足】入力欄が空のときだけ退避内容を復元する（ユーザーがすでに何か入力していれば上書きしない）。
// 復元した場合 true。onRestore は実際に入力バッファへテキストを入れるコールバック。
// 復元後もファイルは消さず、送信時（InputPrompt.tsx の clearPromptStash）に削除される。
export function restorePromptStash(
  targetDir: string,
  currentText: string,
  onRestore: (text: string) => void,
): boolean {
  const stashedPrompt = loadPromptStash(targetDir);
  if (stashedPrompt === null || currentText.length > 0) {
    return false;
  }
  onRestore(stashedPrompt);
  return true;
}

// 【補足】退避ファイルを削除する。もともと存在しない（ENOENT）場合も「消えている」ので成功扱い。
export function clearPromptStash(targetDir: string): boolean {
  try {
    fs.unlinkSync(getPromptStashPath(targetDir));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}
