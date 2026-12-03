/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 承認モード（approval mode: ツール実行時にユーザー確認を求めるかの
// ポリシー。例 'default' / 'auto-edit' / 'yolo' など）の一覧が、core・acp-bridge・SDK の
// 3 か所で食い違っていないこと（drift = ずれ）を検出するテスト。
// 正本は packages/core/src/config/approval-modes.json（他言語の SDK とも共有する契約ファイル）。
// どこか 1 か所だけモードを追加・削除すると、SDK から送ったモードを daemon が拒否するなどの
// 不整合が起きるため、ここで機械的に止める。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { KNOWN_APPROVAL_MODES } from '@qwen-code/acp-bridge/bridgeClient';
import { APPROVAL_MODES } from '@qwen-code/qwen-code-core';
import { DAEMON_APPROVAL_MODES, PERMISSION_MODES } from '../../src/index.js';

// 【補足】import.meta.url は ESM で「このファイル自身の URL」を表す（CommonJS の __dirname 相当）。
// そこからの相対パスで core パッケージの JSON を読み込む。
const crossLanguageContract = JSON.parse(
  readFileSync(
    new URL('../../../core/src/config/approval-modes.json', import.meta.url),
    'utf8',
  ),
) as string[];

describe('approval-mode SDK ↔ core drift detection', () => {
  it('keeps core and SDK contracts synchronized', () => {
    expect([...APPROVAL_MODES]).toEqual(crossLanguageContract);
    expect([...PERMISSION_MODES]).toEqual(crossLanguageContract);
    expect([...KNOWN_APPROVAL_MODES]).toEqual(crossLanguageContract);
    // 【補足】toBe は参照の同一性（Java の ==）を見る。DAEMON_APPROVAL_MODES が別配列のコピーではなく
    // PERMISSION_MODES の別名（エイリアス）であることを保証している。
    expect(DAEMON_APPROVAL_MODES).toBe(PERMISSION_MODES);
  });
});
