/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ToolNames } from '../tools/tool-names.js';
import { record, type ModEvent, type ModInput } from './dispatch.js';
import { MOD_TOOL_RESERVED } from './tool-events.js';
import type { ModToolDialect } from './types.js';

// 【補足】このファイルの役割: toolDialect が 'claude' の Mod に対して、Qwen Code のツール呼び出しを
// Claude Code のツール名・引数の形に見せかけ（view）、Mod が書き換えた結果を Qwen Code の
// ネイティブ形式に戻す変換を提供する。Claude Code 向けに書かれた Mod をそのまま動かすための互換層。
// 呼び出し元: packages/core/src/mods/mod-worker.ts の dispatch()（各 Mod のフック呼び出し直前）。

// 【補足】変換対象のツール一覧。キーは Qwen Code のツール名、tool は Claude Code 側のツール名、
// fields は Mod に見せる（かつ書き換えを許す）引数名。シェル・編集・ファイル書き込みの 3 つだけが対象。
const contracts: Record<string, { tool: string; fields: string[] }> = {
  [ToolNames.SHELL]: { tool: 'Bash', fields: ['command'] },
  [ToolNames.EDIT]: {
    tool: 'Edit',
    fields: ['file_path', 'old_string', 'new_string', 'replace_all'],
  },
  [ToolNames.WRITE_FILE]: { tool: 'Write', fields: ['file_path', 'content'] },
};

const pick = (value: ModInput, keys: readonly string[]): ModInput =>
  Object.fromEntries(
    keys
      .filter((key) => Object.hasOwn(value, key))
      .map((key) => [key, value[key]]),
  );

// 【補足】1 つの Mod フックに渡す入力の「見え方」と、その逆変換関数を返す。
//   - 方言が 'claude' でない、またはイベントが tool.call / tool.check 以外 → 入力をそのまま渡す（恒等変換）。
//   - ツールが組み込みツール（builtinTool。runtime.ts の builtinTool() で、登録ツールが本物の
//     ShellTool/EditTool/WriteFileTool か確認済み）でない、または contracts に無い → undefined を返す。
//     呼び出し側はこの Mod のフックを飛ばして次へ進む（Claude 方言の Mod には見せられないツール）。
//   - tool.check（権限チェック）: ツール名と input を Claude 形式で見せる。toNativeInput は
//     常に元のネイティブ入力を返し、next(e) で下位へ渡すのは元の入力のまま（Claude 形式の値は戻さない）。
//   - tool.call: 予約フィールド（MOD_TOOL_RESERVED）と contracts の fields だけを見せる。
//     toNativeInput は、Mod が返した値に未知のフィールドがあればエラーにし、
//     元の入力から contract の fields を消して Mod の値で置き換えたネイティブ入力を作る
//     （Mod に見せなかった Qwen 固有の引数は元の値のまま保たれる）。
export function modToolInputView(
  event: ModEvent,
  input: ModInput,
  dialect?: ModToolDialect,
  builtinTool?: string,
):
  | { input: ModInput; toNativeInput: (value: ModInput) => ModInput }
  | undefined {
  if (dialect !== 'claude' || (event !== 'tool.call' && event !== 'tool.check'))
    return { input, toNativeInput: (value) => value };
  const tool = input['tool'];
  if (
    typeof tool !== 'string' ||
    tool !== builtinTool ||
    !Object.hasOwn(contracts, tool)
  )
    return undefined;
  const contract = contracts[tool];
  if (event === 'tool.check') {
    if (!record(input['input'])) return undefined;
    return {
      input: {
        ...input,
        tool: contract.tool,
        input: pick(input['input'], contract.fields),
      },
      toNativeInput: () => input,
    };
  }
  const keys = [...MOD_TOOL_RESERVED, ...contract.fields];
  return {
    input: { ...pick(input, keys), tool: contract.tool },
    toNativeInput: (value) => {
      const unsupported = Object.keys(value).find((key) => !keys.includes(key));
      if (unsupported !== undefined)
        throw new Error(
          `Unsupported Claude tool.call field for ${contract.tool}: ${unsupported.slice(0, 64)}.`,
        );
      const native = { ...input };
      for (const key of contract.fields) delete native[key];
      return { ...native, ...pick(value, contract.fields) };
    },
  };
}
