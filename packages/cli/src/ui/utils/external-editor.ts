/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getExternalEditorCommand,
  type EditorType,
} from '@qwen-code/qwen-code-core/utils/editor.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';

// 【補足】このファイルの役割: 入力欄のテキストを外部エディタ（vi / VS Code / notepad 等）で
// 編集させ、編集後のテキストを返す。入力欄で外部エディタを開くキー操作から使われる。
// 呼び出し元: packages/cli/src/ui/components/shared/text-buffer.ts（Ink 版の入力バッファ）、
// packages/cli/src/ui/opentui/input-prompt.tsx（OpenTUI 版の入力プロンプト）。

const debugLogger = createDebugLogger('EXTERNAL_EDITOR');

// 【補足】外部エディタでテキストを編集し、結果を返す（同期処理）。
// 手順:
// 1. 一時ディレクトリに buffer.txt を作る（所有者のみ読み書きできる 0o600）
// 2. エディタコマンドを決める: options.editor（明示指定）→ preferredEditor の解決結果 →
//    環境変数 VISUAL → EDITOR → OS の既定（Windows は notepad、それ以外は vi）の優先順
// 3. options.beforeLaunch() で呼び出し側に端末を明け渡す準備（raw モード解除等）をさせる
// 4. spawnSync で stdio を引き継いで起動し、終了まで待つ（最大 30 分でタイムアウト）
// 5. 正常終了ならファイルを読み、改行を LF に統一して返す。失敗時は例外を投げる
// finally で一時ディレクトリを必ず削除する。
// 【補足】spawnSync はイベントループを止める同期 API。エディタ使用中は TUI の描画も止めたいので意図的に使っている【推測】。
export function editTextInExternalEditor(
  text: string,
  options: {
    editor?: string;
    preferredEditor?: EditorType;
    beforeLaunch: () => void;
  },
): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-edit-'));
  const file = path.join(directory, 'buffer.txt');
  try {
    const resolved =
      !options.editor && options.preferredEditor
        ? getExternalEditorCommand(options.preferredEditor, file)
        : null;
    if (!options.editor && options.preferredEditor && !resolved) {
      debugLogger.warn(
        `Preferred editor "${options.preferredEditor}" not found, falling back to env/default`,
      );
    }
    let command =
      (options.editor || resolved?.command) ??
      process.env['VISUAL'] ??
      process.env['EDITOR'] ??
      (process.platform === 'win32' ? 'notepad' : 'vi');
    let args = resolved?.args ?? [file];
    const shell = resolved
      ? resolved.needsShell
      : process.platform === 'win32' && /\.(cmd|bat)$/i.test(command);
    // 【補足】シェル経由の起動が必要なのは、解決済みエディタが needsShell を指定した場合か、
    // Windows で .cmd/.bat を起動する場合（これらは shell なしでは spawn できない）。
    // シェル経由ではコマンド文字列がシェルに解釈されるため、環境変数由来のコマンドに
    // 危険な文字（" | % !）が含まれていればコマンドインジェクション防止のため拒否する。
    if (shell) {
      if (!resolved && /["|%!]/.test(command)) {
        throw new Error(
          `Editor command contains unsafe characters: ${command}`,
        );
      }
      // These are generated paths, not shell input from the draft.
      // これらは生成されたパスであり、下書き（ユーザー入力）由来のシェル入力ではない。
      // 【補足】空白を含むパスでも壊れないよう二重引用符で囲むだけで十分、という意味。
      command = `"${command}"`;
      args = args.map((arg) => `"${arg}"`);
    }
    fs.writeFileSync(file, text, { encoding: 'utf8', mode: 0o600 });
    options.beforeLaunch();
    debugLogger.warn(
      `Launching external editor (cmd=${command}, shell=${shell})`,
    );
    const { status, error, signal } = spawnSync(command, args, {
      stdio: 'inherit',
      shell,
      timeout: 30 * 60 * 1000,
    });
    if (error) throw error;
    if (signal)
      throw new Error(`External editor was killed by signal ${signal}`);
    if (typeof status === 'number' && status !== 0) {
      throw new Error(`External editor exited with status ${status}`);
    }
    return fs.readFileSync(file, 'utf8').replace(/\r\n?/g, '\n');
  } finally {
    try {
      // Include swap files left by editors; locked files remain best effort.
      // エディタが残したスワップファイルも含めて削除する。ロックされたファイルの削除はベストエフォート。
      fs.rmSync(directory, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup （ベストエフォートの後片付け。失敗しても無視する） */
    }
  }
}
