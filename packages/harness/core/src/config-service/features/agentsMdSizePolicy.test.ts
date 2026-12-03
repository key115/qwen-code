/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agents_md_size_policy 機能ゲート（./agentsMdSizePolicy.ts）のテスト。
// このゲートは AGENTS.md などのプロジェクト文書をプロンプトに読み込むときの最大バイト数（project_doc_max_bytes）を決め、
// 利用側は context/memoryContextManager.ts。不正値は既定 32768 バイトへ安全にフォールバックし、
// 設定サービスからの変更通知はそのままリスナーへ転送されることを確認する。
import { describe, expect, it, vi } from 'vitest';
// 【補足】vi.hoisted() は vi.mock() より先に評価される（vi.mock はファイル先頭へ巻き上げられるため）変数を作る仕組み。
// ここで設定サービス（../index.js）の getConfigValue / subscribeConfigValue をモック関数に差し替え、
// テストから戻り値の指定や、登録されたコールバックの取り出しができるようにしている。
const mocks = vi.hoisted(() => ({
  getConfigValue: vi.fn(),
  subscribeConfigValue: vi.fn(),
}));
vi.mock('../index.js', () => mocks);
import {
  parseAgentsMdSizePolicy,
  getAgentsMdSizePolicy,
  registerAgentsMdSizePolicyFeature,
  onAgentsMdSizePolicyChanged,
} from './agentsMdSizePolicy.js';
describe('agents_md_size_policy', () => {
  // 【補足】%# はテストケースの通し番号。undefined・null・配列・空オブジェクト・文字列、
  // 0／負数／小数／文字列の数値／Infinity などの不正なバイト数はすべて既定値（32_768、source: 'default'）に落ちることを確認する。
  // 数値リテラルの `_` は桁区切り（Java と同じ書き方）。
  it.each([
    undefined,
    null,
    [],
    {},
    'bad',
    { project_doc_max_bytes: 0 },
    { project_doc_max_bytes: -1 },
    { project_doc_max_bytes: 1.5 },
    { project_doc_max_bytes: '32768' },
    { project_doc_max_bytes: Infinity },
  ])('falls back safely: %#', (value) => {
    expect(parseAgentsMdSizePolicy(value)).toEqual({
      projectDocMaxBytes: 32_768,
      source: 'default',
    });
  });
  // 【補足】JSON 文字列でもオブジェクトでも受け付け、正しい値なら source: 'qcs'（設定サービス由来）になることを確認する。
  it('accepts semantic JSON and object payloads', () => {
    mocks.getConfigValue.mockReturnValue('{"project_doc_max_bytes":65536}');
    expect(getAgentsMdSizePolicy()).toEqual({
      projectDocMaxBytes: 65_536,
      source: 'qcs',
    });
    expect(parseAgentsMdSizePolicy({ project_doc_max_bytes: 1024 })).toEqual({
      projectDocMaxBytes: 1024,
      source: 'qcs',
    });
  });
  // 【補足】registerAgentsMdSizePolicyFeature() が subscribeConfigValue() に渡したコールバック（mock.calls の最後の呼び出しの第 2 引数）
  // を取り出して手動で呼び、設定変更通知を擬似的に発生させる。
  // 同じ値が 2 回来ても重複排除せずリスナーを 2 回呼ぶこと（警告の重複抑止は利用側の責任）、
  // dispose()（解除関数）後は呼ばれないことを確認する。
  it('forwards QCS notifications without adding warning dedup and unsubscribes', () => {
    registerAgentsMdSizePolicyFeature();
    const notify = mocks.subscribeConfigValue.mock.calls.at(-1)![1];
    const listener = vi.fn();
    const dispose = onAgentsMdSizePolicyChanged(listener);
    notify({ project_doc_max_bytes: 100 });
    notify({ project_doc_max_bytes: 100 });
    expect(listener).toHaveBeenCalledTimes(2);
    dispose();
    notify(undefined);
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
