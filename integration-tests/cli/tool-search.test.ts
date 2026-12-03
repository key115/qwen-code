/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Integration tests for ToolSearch / deferred-tool flow.
 *
 * Validates the core contract: tools flagged `shouldDefer=true` are NOT in
 * the initial function-declaration list, but the model can reach them via
 * `tool_search` (either by `select:Name` lookup or keyword query) and then
 * invoke them in the same session.
 *
 * Cron tools (cron_create, cron_list, cron_delete) are convenient deferred
 * targets: deterministic, side-effect-free in -p mode, and enabled by default
 * (can be disabled via `experimental.cron: false`).
 *
 * 日本語
 * ToolSearch／遅延ツール（deferred tool）の流れに関する統合テスト。
 *
 * 中核となる契約を検証する: `shouldDefer=true` が付いたツールは最初の関数宣言（function declaration）
 * 一覧には含まれないが、モデルは `tool_search` を使って（`select:Name` による指定、またはキーワード検索で）
 * それらに到達でき、同じセッション内で呼び出せる。
 *
 * cron ツール（cron_create, cron_list, cron_delete）は遅延ツールの検証対象として都合がよい:
 * 決定的で、-p モードでは副作用がなく、既定で有効になっている（`experimental.cron: false` で無効化できる）。
 *
 * 【補足】このファイルの役割: 遅延ツールの仕組みを実モデルで end-to-end に確認する。遅延ツールは
 * ツール定義（スキーマ）をすべて最初からモデルに送るとコンテキストウィンドウを圧迫するため、
 * 必要になったときだけ tool_search でスキーマを読み込ませる設計【推測】。
 * 判定はモデルの発話ではなくテレメトリのツール呼び出しログ（rig.readToolLogs()）で行う。
 * tool_search ツール本体は packages/core/src/tools/tool-search.ts にある。
 */

import { describe, it, expect, afterEach } from 'vitest';
import {
  TestRig,
  printDebugInfo,
  validateModelOutput,
} from '../test-helper.js';

describe('tool-search / deferred tools', () => {
  let rig: TestRig;

  afterEach(async () => {
    if (rig) await rig.cleanup();
  });

  it('reveals a deferred tool via select: and lets the model invoke it', async () => {
    // 【補足】select: 指定で cron_list を発見させ、続けて cron_list を呼べること、
    // かつ呼び出し順が tool_search → cron_list であることを検証する。
    rig = new TestRig();
    await rig.setup('tool-search-select-then-invoke');

    // Force the model down the select: path so the assertion isn't dependent
    // on whether the model spontaneously chose keyword search vs. select.
    // 日本語
    // モデルに select: 経路を強制し、モデルが自発的にキーワード検索と select のどちらを選ぶかに
    // アサーションが左右されないようにする。
    const result = await rig.run(
      'Step 1: call the tool_search tool with query "select:cron_list". ' +
        'Step 2: call cron_list with no arguments. ' +
        'Step 3: reply with just the word "done".',
    );

    const foundSearch = await rig.waitForToolCall('tool_search');
    const foundList = await rig.waitForToolCall('cron_list');

    if (!foundSearch || !foundList) {
      printDebugInfo(rig, result, {
        'tool_search found': foundSearch,
        'cron_list found': foundList,
      });
    }

    expect(foundSearch, 'expected tool_search to be called').toBeTruthy();
    expect(
      foundList,
      'cron_list must succeed after tool_search reveals it',
    ).toBeTruthy();

    // Order matters: tool_search must come before cron_list. If cron_list
    // were called first, the API would have rejected it (schema not loaded).
    // 日本語
    // 順序が重要: tool_search は cron_list より先でなければならない。もし cron_list が先に呼ばれていたら、
    // API はそれを拒否していたはずである（スキーマが未読み込みのため）。
    const calls = rig.readToolLogs().map((l) => l.toolRequest.name);
    const searchIdx = calls.indexOf('tool_search');
    const listIdx = calls.indexOf('cron_list');
    expect(searchIdx).toBeGreaterThanOrEqual(0);
    expect(listIdx).toBeGreaterThan(searchIdx);

    validateModelOutput(result, null, 'select-then-invoke');
  });

  it('finds deferred tools via keyword search', async () => {
    // 【補足】キーワード検索（select: 接頭辞なし）で tool_search が呼ばれることを検証する。
    rig = new TestRig();
    await rig.setup('tool-search-keyword');

    // The tool_search response is a synthetic <functions>...</functions>
    // block; we check the ARGS the model sent (a keyword query, not select:)
    // and trust the schema-loading behavior covered above.
    // 日本語
    // tool_search の応答は合成された <functions>...</functions> ブロックである。ここではモデルが送った
    // 引数（select: ではなくキーワードのクエリ）を確認し、スキーマ読み込みの挙動は上のテストでカバー済みとして信頼する。
    const result = await rig.run(
      'Use the tool_search tool with the keyword query "cron schedule" ' +
        '(no select: prefix). Then reply with just the word "ok".',
    );

    const foundSearch = await rig.waitForToolCall('tool_search');
    expect(foundSearch, 'expected tool_search to be called').toBeTruthy();

    const searchCalls = rig
      .readToolLogs()
      .filter((l) => l.toolRequest.name === 'tool_search');
    expect(searchCalls.length).toBeGreaterThan(0);

    // At least one tool_search call must have used a keyword query.
    // 少なくとも 1 回の tool_search 呼び出しがキーワードクエリを使っていなければならない。
    // 【補足】引数の JSON が壊れている場合は catch で false 扱いにする。
    const usedKeyword = searchCalls.some((c) => {
      try {
        const args = JSON.parse(c.toolRequest.args || '{}');
        const q = String(args.query ?? '');
        return q.length > 0 && !q.toLowerCase().startsWith('select:');
      } catch {
        return false;
      }
    });
    expect(
      usedKeyword,
      `expected at least one keyword tool_search; saw args: ${searchCalls
        .map((c) => c.toolRequest.args)
        .join(' | ')}`,
    ).toBeTruthy();

    validateModelOutput(result, null, 'keyword search');
  });

  it('does not register deferred tools when their feature flag is off', async () => {
    // 【補足】機能フラグ（experimental.cron: false）が OFF なら cron ツールはそもそも登録されず、
    // tool_search 自体は使えるが cron_list / cron_create は呼ばれないことを検証する。
    rig = new TestRig();
    await rig.setup('tool-search-no-cron', {
      settings: { experimental: { cron: false } },
    });

    const result = await rig.run(
      'Call tool_search with query "select:cron_list". ' +
        'Then reply with the literal text "missing" if cron_list was not in the result, ' +
        'or "found" if it was.',
    );

    const foundSearch = await rig.waitForToolCall('tool_search');
    expect(foundSearch, 'tool_search should still be available').toBeTruthy();

    // cron_list must NOT have been invoked — it was never registered.
    // cron_list は呼ばれていてはならない — そもそも登録されていないため。
    const calls = rig.readToolLogs().map((l) => l.toolRequest.name);
    expect(calls).not.toContain('cron_list');
    expect(calls).not.toContain('cron_create');

    validateModelOutput(result, null, 'no-cron');
  });
});
