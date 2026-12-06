/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  PermissionModes,
  permissionRuleValueToString,
  rulesForToolName,
  type ToolCheckContext,
} from '@qwen-code/core';
import { buildSdkMemoryPermissionUpdates } from './sdkMemory.js';
import {
  checkWritePermissionForPath,
  matchingRuleForInput,
} from '../../core/src/tools/filesystem-permissions/filesystem.js';
import { withSessionModeForTest } from '../../core/src/test-utils/config.js';
import type { ToolPermissionReason } from '../../core/src/tools/tool-checkers/checker-reasons.js';

// 【補足】このファイルの役割: sdkMemory.ts の buildSdkMemoryPermissionUpdates() が作る
// 「メモリルート配下へのアクセス許可ルール」が、Windows のパス表記でも core の実際の権限判定
// （ファイル書き込みチェッカー）で正しく効くかを確認する結合寄りのテスト。
// SDK クライアントが登録したメモリ用ディレクトリには承認なしで書けるが、その外や読み取り専用ルートには
// 書けない、というセキュリティ上の境界を検証する。
// 権限判定は core のソース（filesystem.ts など）を相対パスで直接 import して使う。

// 【補足】プラットフォーム判定を 'windows' に固定し、Linux 上の CI でも Windows のパス処理
// （ドライブレター、バックスラッシュ、大文字小文字の無視）を通す。
// vi.resetModules() はモジュールキャッシュを消し、モック適用後の platform.js が確実に使われるようにするため【推測】。

vi.hoisted(() => vi.resetModules());
vi.mock('../../core/src/utils/platform.js', () => ({
  getPlatform: () => 'windows',
}));

// 【補足】登録するメモリルート（root）、書き込み対象ファイル（target）、セッションの作業ディレクトリ（cwd）。
// cwd とルートを別ディレクトリにして、「作業ディレクトリ配下だから許可された」のではないことを保証する。
const root = 'C:\\Users\\tester\\gen-root';
const target = root + '\\MEMORY.md';
const cwd = 'C:\\Users\\tester\\gen-work';

// 【補足】指定したルートと access から権限ルールを作り、権限チェッカーに渡すコンテキストを組み立てる。
//   1. buildSdkMemoryPermissionUpdates() で addRules 更新を作る
//   2. ルール値を文字列表現（例: 'Edit(//C:/Users/.../**)'）に変換し、セッション単位の allow ルールにする
//   3. モードは DontAsk（確認ダイアログを出さず、ルールで許可されないものは拒否する）
// rulesForToolName() で Write ツールに関係するルールだけを取り出して渡す。
function contextForRoot(
  access: 'read' | 'read-write',
  rootPath = root,
): ToolCheckContext<ToolPermissionReason> {
  const [update] = buildSdkMemoryPermissionUpdates([
    { id: 'tenant', path: rootPath, access },
  ]);
  if (update?.type !== 'addRules') throw new Error('Expected memory root rules');
  const rules = {
    allow: { session: update.rules.map(permissionRuleValueToString) },
    deny: {},
    ask: {},
  };
  return {
    mode: PermissionModes.DontAsk,
    rules,
    cwd,
    additionalDirectories: [root],
    rulesForTool: rulesForToolName(rules, 'Write'),
    toolUseId: 'memory-write',
  };
}

// 【補足】Write ツール用の書き込み権限チェッカー。checkWritePermissionForPath() が 'ask'（要確認）を返した場合、
// withSessionModeForTest() がセッションのモード（ここでは DontAsk → 拒否）に従って最終判定に変換する。
const writeChecker = withSessionModeForTest({
  check(input, context) {
    return checkWritePermissionForPath(
      input['file_path'] as string,
      context,
      context.cwd,
    );
  },
}, 'Write');

describe('SDK memory Windows permissions', () => {
  // 【補足】ルートの表記揺れ（そのまま / 末尾にバックスラッシュ / 小文字ドライブ + スラッシュ区切り）のどれで登録しても、
  // 配下の MEMORY.md への書き込みが allow ルールで許可されることを確認する。
  // 正規化が不十分だと、SDK 利用者の書き方次第でメモリ書き込みが拒否されてしまう。
  it.each([root, root + '\\', 'c:/Users/tester/gen-root'])(
    'allows writes under the read-write root %s in dontAsk mode',
    async (rootPath) => {
      const result = await writeChecker.check(
        { file_path: target },
        contextForRoot('read-write', rootPath),
      );
      expect(result).toMatchObject({
        kind: 'allow',
        extra: { decisionPoint: 'fs_write.rule.allow' },
      });
    },
  );

  // 【補足】前方一致の落とし穴の確認: 'gen-root-other' は文字列としては 'gen-root' で始まるが、
  // 別ディレクトリなので許可してはならない。DontAsk モードにより拒否（mode.dont_ask.deny）になる。
  it('does not grant writes outside the registered root', async () => {
    const result = await writeChecker.check(
      { file_path: 'C:\\Users\\tester\\gen-root-other\\MEMORY.md' },
      contextForRoot('read-write'),
    );
    expect(result).toMatchObject({
      kind: 'deny',
      extra: { decisionPoint: 'mode.dont_ask.deny' },
    });
  });

  // 【補足】read のルートには Read ルールだけが作られるので、読み取り（'read'）は一致するルールがあり、
  // 編集（'edit'）は一致せず、実際の書き込みチェックも拒否されることを確認する。
  it('grants reads but does not grant writes for a read-only root', async () => {
    const context = contextForRoot('read');
    expect(
      matchingRuleForInput(target, context, 'read', 'allow', cwd),
    ).not.toBeNull();
    expect(
      matchingRuleForInput(target, context, 'edit', 'allow', cwd),
    ).toBeNull();
    expect(
      await writeChecker.check({ file_path: target }, context),
    ).toMatchObject({ kind: 'deny' });
  });
});
