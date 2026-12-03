/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commands/agents/index.ts の createAgentsCommand() が組み立てる
// `qwen agents` コマンドの「外形」（名前・別名・説明文・オプション）を検証するユニットテスト。
// 実際の一覧表示処理（list.ts の handleList）は動かさず、commander の Command オブジェクトの
// 定義内容だけを確認する。コマンド名や別名が変わると利用者のスクリプトが壊れるため、ここで固定している。
import { describe, it, expect, vi } from 'vitest';

// 【補足】preAction フックで読み込まれる出力リスナー初期化をモック（空関数）にする。
// このテストではアクションを実行しないが、本物を読み込むと core の出力イベント購読など
// 余計な副作用が発生しうるため差し替えておく。
// vi.mock は import より前に巻き上げ（hoist）られて実行されるので、下の import にも効く。
vi.mock('../../utils/outputListeners.js', () => ({
  initializeOutputListenersAndFlush: vi.fn(),
}));

// 【補足】deferred.js の defer() を「受け取ったコマンドをそのまま返す」恒等関数に差し替える。
// 【推測】遅延登録ラッパーを無効化し、テスト内で Command の中身を直接検査できるようにする意図。
vi.mock('../../deferred.js', () => ({
  defer: (cmd: Record<string, unknown>) => cmd,
}));

import { createAgentsCommand } from './index.js';

describe('agentsCommand', () => {
  // 【補足】コマンド名が 'agents'、別名に 'agent' を含み、説明文に "agent" が入ることを確認。
  // cmd.name() / aliases() / description() は commander の Command が提供するゲッター。
  it('has the expected command signature', () => {
    const cmd = createAgentsCommand();
    expect(cmd.name()).toBe('agents');
    expect(cmd.aliases()).toContain('agent');
    expect(cmd.description()).toMatch(/agent/i);
  });

  // 【補足】親コマンドに --setting-sources オプション（読み込む設定ソースの絞り込み）が
  // 登録されていることを確認。cmd.options は Option の配列で、o.long は '--xxx' 形式の長い名前。
  it('registers setting-sources option', () => {
    const cmd = createAgentsCommand();
    const optionFlags = cmd.options.map((o) => o.long);
    expect(optionFlags).toContain('--setting-sources');
  });
});
