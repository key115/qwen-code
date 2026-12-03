/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MANAGED_AUTOMATION_GATE_TOOL,
  ManagedAutomationGateTool,
  parseManagedAutomationGateResult,
} from './managed-automation-gate-tool.js';
import { createManagedToolSet } from './managed-runtime-tool-executor.js';

// 【補足】このファイルの役割: managed-automation-gate-tool.ts の単体テスト。
// 「ゲート」はスケジュール実行（自動化）を走らせるかを決める事前チェック用シェルコマンドで、
// このツールはワーカー内部専用（モデルには見せない）。テストでは次を確認する:
// 1. createManagedToolSet()（managed-runtime-tool-executor.ts）で通常のワーカーツールと並んで
//    登録され、セッションのディレクトリ（ここでは一時ディレクトリ）で実際にコマンドが動くこと。
// 2. 結果が quiet / output / failed の構造化 JSON で返り、parseManagedAutomationGateResult()
//    （hosted-automation-gate.ts から使われる）で読み戻せること。
// 3. 空コマンドやバックグラウンド実行（`&`）は実行前に拒否されること。
// モックは使わず実シェルを起動する統合寄りのテストなので、POSIX シェル前提で Windows ではスキップする。

describe.skipIf(process.platform === 'win32')(
  'ManagedAutomationGateTool',
  () => {
    let workspace: string;

    beforeEach(async () => {
      workspace = await mkdtemp(path.join(tmpdir(), 'qwen-gate-tool-'));
    });

    afterEach(async () => {
      await rm(workspace, { recursive: true, force: true });
    });

    // 【補足】ワーカーと同じ方法でツールセットを組み立て、ゲートツールを名前で取り出すヘルパー。
    // `as ManagedAutomationGateTool` は TypeScript の型アサーション（Java のキャストに近いが実行時検査なし）。
    const toolOf = () => {
      const tools = createManagedToolSet(workspace, 'session-gate');
      const tool = tools.tools.get(MANAGED_AUTOMATION_GATE_TOOL);
      expect(tool).toBeInstanceOf(ManagedAutomationGateTool);
      return tool as ManagedAutomationGateTool;
    };

    // 【補足】ゲートコマンドを実行し、ツールの返す llmContent（JSON テキスト）を
    // 本番と同じパーサーで構造化結果に戻すヘルパー。AbortController は中断用シグナルの生成用（ここでは中断しない）。
    const run = async (gate: string) => {
      const result = await toolOf()
        .build({ gate })
        .execute(new AbortController().signal);
      return parseManagedAutomationGateResult([
        { text: result.llmContent as string },
      ]);
    };

    it('is admitted beside the worker tools and runs in the Session directory', async () => {
      expect(await run('printf "%s" "$PWD"')).toMatchObject({
        kind: 'output',
        // The shell reports the canonical path (macOS: /private/var/...).
        // シェルは正規化済みの実パスを返す（macOS では /tmp が /private/var/... へのシンボリックリンクのため）。
        // そのため期待値も realpath() で解決している。
        stdout: await realpath(workspace),
        truncated: false,
      });
    });

    // 【補足】ランナーの 3 種類の結果を確認: 出力なしで成功 → quiet（何もしなくてよい）、
    // 出力あり → output（stdout を後続の自動化に渡す）、非 0 終了 → failed（終了コードと stderr を保持）。
    it('answers the runner’s three outcomes as structured results', async () => {
      expect(await run('true')).toMatchObject({ kind: 'quiet' });
      expect(await run('printf "event: comment\\n"')).toMatchObject({
        kind: 'output',
        stdout: 'event: comment\n',
      });
      expect(await run('echo nope >&2; exit 3')).toMatchObject({
        kind: 'failed',
        detail: 'exited with code 3',
        stderr: 'nope\n',
      });
    });

    // 【補足】build()（引数検証＋呼び出し生成）の段階で例外になり、コマンドは一切実行されないことを確認。
    it('refuses what the gate contract refuses before running anything', () => {
      const tool = toolOf();
      expect(() => tool.build({ gate: '' })).toThrow(
        /gate must be a non-empty/,
      );
      expect(() => tool.build({ gate: 'sleep 5 &' })).toThrow(
        /must not background/,
      );
    });
  },
);

describe('parseManagedAutomationGateResult', () => {
  // 【補足】パーサーは Broker に保存された結果（再試行時に読み戻す）を信頼しすぎないよう、
  // 形式が正しいものだけを受け付け、それ以外は null を返す。durationMs は整数・非負に丸める。
  it('reads only a well-formed result, else null', () => {
    expect(
      parseManagedAutomationGateResult([
        { text: '{"kind":"quiet","durationMs":3}' },
      ]),
    ).toEqual({ kind: 'quiet', durationMs: 3 });
    expect(
      parseManagedAutomationGateResult([
        { text: '{"kind":"blocked","reason":"r","rule":"Monitor(x)"}' },
      ]),
    ).toEqual({ kind: 'blocked', reason: 'r', rule: 'Monitor(x)' });
    // A worker clock stepped back mid-probe: the records only take a whole,
    // non-negative count.
    // プローブ中にワーカーの時計が巻き戻った場合（負の所要時間）: 記録は非負の整数しか受け付けないため 0 に補正される。
    expect(
      parseManagedAutomationGateResult([
        {
          text: JSON.stringify({
            kind: 'output',
            stdout: 'x',
            truncated: false,
            durationMs: -3,
          }),
        },
      ]),
    ).toEqual({ kind: 'output', stdout: 'x', truncated: false, durationMs: 0 });
    expect(
      parseManagedAutomationGateResult([
        { text: JSON.stringify({ kind: 'quiet', durationMs: 4.6 }) },
      ]),
    ).toEqual({ kind: 'quiet', durationMs: 5 });
    // 【補足】以下はいずれも不正: パートなし、JSON でない、配列、必須項目欠落、未知の kind、テキスト以外のパート。
    for (const parts of [
      [],
      [{ text: 'not json' }],
      [{ text: '[]' }],
      [{ text: '{"kind":"output"}' }],
      [{ text: '{"kind":"weird"}' }],
      [{ inlineData: {} }],
    ]) {
      expect(parseManagedAutomationGateResult(parts)).toBeNull();
    }
  });
});
