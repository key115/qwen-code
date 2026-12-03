/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { acpChildExtraArgs } from './acp-child-extra-args.js';

// 【補足】このファイルの役割: acpChildExtraArgs()（`qwen serve` が ACP 子プロセス `qwen --acp` を起動する際に、
// 親のオプションから子へ引き継ぐ追加 CLI フラグを組み立てる関数）の単体テスト。
// 呼び出し元は serve/run-qwen-serve.ts と serve/server.ts。

describe('acpChildExtraArgs', () => {
  // 【補足】引き継ぐフラグが 1 つも無いときは空配列ではなく undefined を返すこと（呼び出し側が「追加引数なし」と判断できる）。
  it('returns undefined when no child flags are set', () => {
    expect(acpChildExtraArgs({})).toBeUndefined();
    expect(acpChildExtraArgs({ experimentalLsp: false })).toBeUndefined();
    expect(
      acpChildExtraArgs({ restoreAskUserQuestion: false }),
    ).toBeUndefined();
  });

  // 【補足】各フラグ単独、および両方指定時に、決まった順序（LSP → restore）で並ぶこと。
  it('merges lsp and restore flags in spawn order', () => {
    expect(acpChildExtraArgs({ experimentalLsp: true })).toEqual([
      '--experimental-lsp',
    ]);
    expect(acpChildExtraArgs({ restoreAskUserQuestion: true })).toEqual([
      '--restore-ask-user-question',
    ]);
    expect(
      acpChildExtraArgs({
        experimentalLsp: true,
        restoreAskUserQuestion: true,
      }),
    ).toEqual(['--experimental-lsp', '--restore-ask-user-question']);
  });
});
