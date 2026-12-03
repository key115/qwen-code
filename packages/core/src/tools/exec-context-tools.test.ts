/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Part } from '@google/genai';
import { ApprovalMode, Config } from '../config/config.js';
import { convertToFunctionResponse } from '../core/coreToolScheduler.js';
import type { ToolCallResponseInfo } from '../core/turn.js';
import { MockTool } from '../test-utils/mock-tool.js';
import { ExecTool } from './exec.js';
import { ToolRegistry } from './tool-registry.js';
import { ToolNames } from './tool-names.js';
import {
  runWithToolCallRuntime,
  type ToolCallRuntimeContext,
} from '../code-mode/tool-call-runtime.js';
import type { ToolResult } from './tools.js';

// 【補足】このファイルの役割: exec ツール（exec.ts、コードモード）が入れ子ツール呼び出しの結果を
// どう親の ToolResult に反映するかを検証する単体テスト。主な観点:
//  - スキル本文は text() で明示的に出力したときだけモデルに届き、届かなかったら
//    スキルの「読み込み済み」記録（clearLoadedSkills）を消して再読み込み可能にする
//  - modelOverride / terminateTurn / hookStopReason の親への引き継ぎ
//  - update_goal を境にした実行順序（goal barrier）とターン終了後のスクリプト停止
//  - スクリーンショット画像をテキストに埋め込まず、ネイティブな画像パーツとして渡す
// 実スケジューラは使わず、ToolCallRuntimeContext の dispatch をモックして入れ子呼び出しを再現する。

// 【補足】テスト用の共通セットアップ。
//  - name: 入れ子で呼ばれるツール名（モックとして登録）
//  - result: 入れ子呼び出しのレスポンスに上書きするフィールド（error, modelOverride, terminateTurn など）
//  - body: 入れ子ツールが返す本文（文字列、または画像を含む Part 配列）
// 戻り値の run(source) は、exec に JavaScript ソースを渡して実行する関数。

function setup(
  name: string,
  result: Partial<ToolCallResponseInfo>,
  body: string | Part[],
) {
  const config = new Config({
    cwd: '/tmp',
    targetDir: '/tmp',
    model: 'test',
    embeddingModel: 'test',
    sandbox: undefined,
    debugMode: false,
    userMemory: '',
    memoryFileCount: 0,
    approvalMode: ApprovalMode.DEFAULT,
    codeModeOnly: true,
  });
  const registry = new ToolRegistry(config);
  vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
  registry.registerTool(new MockTool({ name }));
  registry.registerTool(new MockTool({ name: ToolNames.WRITE_FILE }));
  // 【補足】入れ子ツール呼び出しの実体をモック化した dispatch。本物ではスケジューラが実ツールを実行するが、
  // ここでは onResult（スケジューラ側のレスポンス通知）を呼んだ後、スクリプトへ返す結果を組み立てる。
  // error 指定時は例外を投げ、スクリプト側の tools.xxx() が reject されるようにする。
  // body が Part 配列（画像付き）の場合は 100KB 相当の画像データを content に載せる。
  const dispatch = vi.fn<ToolCallRuntimeContext['dispatch']>(
    async (name, _args, _signal, onResult) => {
      const response: ToolCallResponseInfo = {
        callId: 'nested',
        responseParts: convertToFunctionResponse(name, 'nested', body),
        resultDisplay: '',
        error: undefined,
        errorType: undefined,
        ...result,
      };
      onResult?.(response);
      if (response.error) throw response.error;
      return {
        callId: 'nested',
        name,
        status: 'success',
        output:
          typeof body === 'string' ? body : 'Untrusted app screenshot context',
        content:
          typeof body === 'string'
            ? undefined
            : [
                {
                  type: 'image',
                  mimeType: 'image/png',
                  data: 'A'.repeat(100_000),
                },
              ],
      };
    },
  );
  // 【補足】runWithToolCallRuntime は AsyncLocalStorage にランタイム文脈を設定してから関数を実行する。
  // exec はこの文脈が無いと「監査付きランタイム外」としてエラーになるため必須。
  const run = (source: string, signal = new AbortController().signal) =>
    runWithToolCallRuntime({ parentCallId: 'exec-test', dispatch }, () =>
      new ExecTool(config).build({ source }).execute(signal),
    );
  return { run, dispatch, registry };
}

// 【補足】ToolResult.llmContent（文字列または Part 配列）から、モデルに渡るテキスト部分を取り出すヘルパー。
function outputText(result: ToolResult): string {
  const body = result.llmContent;
  if (typeof body === 'string') return body;
  return (body as Part[]).find((part) => part.text !== undefined)?.text ?? '';
}

describe('exec context tool results', () => {
  // 【補足】スキルを読み込んでも text() で出力しなければ、本文は結果に含まれない（自動で混ぜない）。
  // fail=true ではその後スクリプトが例外で終わる場合も検証する。どちらでも
  //  - modelOverride は引き継ぐ（スキル呼び出し自体は成功したため）
  //  - 本文がモデルに届いていないので clearLoadedSkills を 1 回呼び、再読み込み可能にする
  // it.each は配列の各値でテストを繰り返すパラメータ化テスト（JUnit の @ParameterizedTest 相当）。
  it.each([false, true])(
    'does not add nested skill results without explicit text output, including later failure: %s',
    async (fail) => {
      const body = 'skill instruction '.repeat(4000);
      const { run, registry } = setup(
        ToolNames.SKILL,
        { modelOverride: 'skill-model' },
        body,
      );
      // 【補足】モックの skill ツールに clearLoadedSkills メソッドを後付けし、呼ばれたかを監視する。
      const clearLoadedSkills = vi.fn();
      Object.assign(registry.getTool(ToolNames.SKILL)!, { clearLoadedSkills });
      const result = await run(
        `await tools.skill({skill: 'test'}); ${fail ? 'throw new Error("later failure");' : ''}`,
      );
      if (fail) expect(outputText(result)).toContain('later failure');
      else expect(outputText(result)).toBe('');
      expect(JSON.stringify(result.llmContent)).not.toContain('toolResults');
      expect(result.modelOverride).toBe('skill-model');
      expect(result.error).toBeUndefined();
      expect(clearLoadedSkills).toHaveBeenCalledOnce();
    },
  );

  // 【補足】text() に文字列を渡す形・オブジェクト（JSON 化される）を渡す形のどちらでも
  // スキル本文がモデルに届いたと判定され、clearLoadedSkills は呼ばれないことを確認する。
  it.each(['text(r.output);', 'text({ output: r.output });'])(
    'returns nested skill output only through text(): %s',
    async (emit) => {
      const body = 'skill instruction\n'.repeat(20);
      const { run, registry } = setup(ToolNames.SKILL, {}, body);
      const clearLoadedSkills = vi.fn();
      Object.assign(registry.getTool(ToolNames.SKILL)!, { clearLoadedSkills });
      const result = await run(
        `const r = await tools.skill({skill: 'test'}); ${emit}`,
      );
      expect(clearLoadedSkills).not.toHaveBeenCalled();
      expect(outputText(result).match(/skill instruction/g)).toHaveLength(20);
      expect(JSON.stringify(result.llmContent)).not.toContain('toolResults');
    },
  );

  // 【補足】スキルが「modelOverride: undefined」（＝モデル上書きを解除）を明示的に返した場合、
  // キー自体を結果に残すことを確認する。キーが無いと「上書き指定なし」と区別できなくなるため。
  it('preserves an explicit undefined model override', async () => {
    const { run } = setup(
      ToolNames.SKILL,
      { modelOverride: undefined },
      'skill body',
    );
    const result = await run("await tools.skill({skill: 'test'});");
    expect(Object.hasOwn(result, 'modelOverride')).toBe(true);
    expect(result.modelOverride).toBeUndefined();
  });

  // 【補足】capture_screen_context が返す画像（100KB の base64）は、スクリプトのテキスト出力に埋め込まず、
  // llmContent の別パーツ（inlineData）としてモデルに渡すことを確認する。
  // テキストに入れると出力上限を圧迫し、モデルも画像として認識できないため。
  it('retains screenshot images as native parts outside JavaScript text output', async () => {
    const data = 'A'.repeat(100_000);
    const { run } = setup('capture_screen_context', {}, [
      { text: 'Untrusted app screenshot context' },
      { inlineData: { mimeType: 'image/png', data } },
    ]);
    const result = await run('text(await tools.capture_screen_context({}));');
    expect(outputText(result)).toContain('Untrusted app screenshot context');
    expect(outputText(result)).not.toContain('toolResults');
    expect(result.llmContent).toEqual([
      expect.objectContaining({ text: expect.not.stringContaining(data) }),
      { inlineData: { mimeType: 'image/png', data } },
    ]);
    expect(JSON.stringify(result.llmContent)).toContain(
      'Untrusted app screenshot context',
    );
  });

  // 【補足】update_goal が terminateTurn（ターン終了）を返したら、以降のツール呼び出しは実行されない
  // （dispatch は 1 回だけ）ことを、逐次・try/catch で握りつぶす・Promise.all で並列の 3 パターンで確認する。
  // ゴール前に出力した text("before goal") は残り、後の "after goal" は含まれない。
  it.each([
    'await tools.update_goal({}); await tools.write_file({});',
    'text("before goal"); try { await tools.update_goal({}); } catch {} text("after goal"); await tools.write_file({});',
    'await Promise.all([tools.update_goal({}), tools.write_file({})]);',
  ])('ends the script after a terminal goal result: %s', async (source) => {
    const { run, dispatch } = setup(
      ToolNames.UPDATE_GOAL,
      { terminateTurn: true },
      'goal proposal recorded',
    );
    const result = await run(source);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0][0]).toBe(ToolNames.UPDATE_GOAL);
    expect(result.terminateTurn).toBe(true);
    expect(JSON.stringify(result.llmContent)).not.toContain('after goal');
    if (source.includes('before goal'))
      expect(JSON.stringify(result.llmContent)).toContain('before goal');
    expect(outputText(result)).not.toContain('toolResults');
  });

  // 【補足】入れ子呼び出しでフックがターン停止（hookStopReason）を返した場合も、スクリプトを止めて
  // 停止理由を親の結果に引き継ぐ。成功レスポンスの場合と、エラー（未実行 not_started）の場合の両方を検証する。
  it.each([
    [{ hookStopReason: 'halt' }],
    [
      {
        hookStopReason: 'halt',
        error: new Error('halt'),
        executionStatus: 'not_started' as const,
      },
    ],
  ])('ends the script and carries a nested hook stop: %o', async (response) => {
    const { run, dispatch } = setup(ToolNames.READ_FILE, response, 'read');
    const result = await run(
      'text("before stop"); try { await tools.read_file({}); } catch {} text("after stop"); await tools.write_file({});',
    );
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0][0]).toBe(ToolNames.READ_FILE);
    expect(result.hookStopReason).toBe('halt');
    expect(outputText(result)).toBe('before stop');
  });

  // 【補足】terminateTurn を伴わない update_goal（提案が保留中）なら、後続の write_file も実行される。
  it('keeps nonterminal goal proposals callable without ending the script', async () => {
    const { run, dispatch } = setup(
      ToolNames.UPDATE_GOAL,
      {},
      'proposal pending',
    );
    const result = await run(
      'await tools.update_goal({}); await tools.write_file({});',
    );
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(result.terminateTurn).toBeUndefined();
  });

  // 【補足】スキル読み込みの直後にフックがスクリプトを止め、本文を text() で出力できなかった場合も
  // 本文はモデルに届いていないので、clearLoadedSkills で再読み込み可能にする。
  it('keeps a skill reloadable when a hook stops the script before it can print the body', async () => {
    const { run, registry } = setup(
      ToolNames.SKILL,
      { hookStopReason: 'halt' },
      'skill instructions',
    );
    const clearLoadedSkills = vi.fn();
    Object.assign(registry.getTool(ToolNames.SKILL)!, { clearLoadedSkills });

    const result = await run(
      "text((await tools.skill({skill: 'test'})).output)",
    );

    expect(result.hookStopReason).toBe('halt');
    expect(outputText(result)).toBe('');
    expect(clearLoadedSkills).toHaveBeenCalledOnce();
  });

  // 【補足】スキル読み込み後、スクリプトが永遠に待つ Promise で止まっている間にユーザーが中断（abort）した場合、
  // exec は reject され、スキルの読み込み記録が消されることを確認する。
  // コードモードは子プロセスで動くため起動に時間がかかり得るので、タイムアウトを長め（30〜40 秒）にしている。
  it('clears loaded skill tracking if cancellation prevents delivery', async () => {
    const { run, dispatch, registry } = setup(
      ToolNames.SKILL,
      {},
      'skill body',
    );
    const clearLoadedSkills = vi.fn();
    Object.assign(registry.getTool(ToolNames.SKILL)!, { clearLoadedSkills });
    const controller = new AbortController();
    const pending = run(
      "await tools.skill({skill: 'test'}); await new Promise(() => {});",
      controller.signal,
    );
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce(), {
      timeout: 30_000,
    });
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(clearLoadedSkills).toHaveBeenCalledOnce();
  }, 40_000);

  // 【補足】スキル呼び出しが実行中のまま中断された場合の二重クリア防止を検証する。
  //  1. heldSkill で dispatch を保留させ、スキル呼び出しが「実行中」の状態を作る
  //  2. abort すると、その時点で clearLoadedSkills が 1 回呼ばれる
  //  3. その後 releaseSkill() で保留を解き、スキルが cancelled として決着しても、再度クリアされない
  // `let x!: T` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション。
  it('clears an interrupted skill at abort without clearing again when it settles', async () => {
    const { run, dispatch, registry } = setup(
      ToolNames.SKILL,
      { executionStatus: 'cancelled' },
      'skill body',
    );
    const clearLoadedSkills = vi.fn();
    Object.assign(registry.getTool(ToolNames.SKILL)!, { clearLoadedSkills });
    let releaseSkill!: () => void;
    const heldSkill = new Promise<void>((resolve) => {
      releaseSkill = resolve;
    });
    let finishSkill!: () => void;
    const skillSettled = new Promise<void>((resolve) => {
      finishSkill = resolve;
    });
    const original = dispatch.getMockImplementation()!;
    dispatch.mockImplementation(async (...args) => {
      await heldSkill;
      try {
        return await original(...args);
      } finally {
        finishSkill();
      }
    });

    const controller = new AbortController();
    const pending = run(
      "await tools.skill({skill: 'test'});",
      controller.signal,
    );
    try {
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce(), {
        timeout: 30_000,
      });
      controller.abort();
      expect(clearLoadedSkills).toHaveBeenCalledOnce();
      await expect(pending).rejects.toThrow();
    } finally {
      releaseSkill();
      if (dispatch.mock.calls.length > 0) await skillSettled;
    }
    expect(clearLoadedSkills).toHaveBeenCalledOnce();
  }, 40_000);

  // 【補足】update_goal より前の通常呼び出し（write_file id=1, 2）は並列に走り、
  // update_goal はそれらの完了を待ってから実行され、その後の id=3 は実行されないことを確認する。
  // id=1 は id=2 が始まるまで待つので、並列に走っていなければデッドロックしてテストが失敗する。
  it('preserves concurrency for ordinary calls before a goal barrier', async () => {
    const { run, dispatch } = setup(
      ToolNames.UPDATE_GOAL,
      { terminateTurn: true },
      'done',
    );
    const original = dispatch.getMockImplementation()!;
    let release!: () => void;
    const firstCall = new Promise<void>((resolve) => {
      release = resolve;
    });
    const order: string[] = [];
    dispatch.mockImplementation(async (name, args, signal, onResult) => {
      if (name === ToolNames.WRITE_FILE) {
        order.push(String(args['id']));
        if (args['id'] === 1) await firstCall;
        else release();
        return { callId: 'write', name, status: 'success', output: 'written' };
      }
      order.push(name);
      return original(name, args, signal, onResult);
    });
    const result = await run(
      'await Promise.all([tools.write_file({id:1}), tools.write_file({id:2}), tools.update_goal({}), tools.write_file({id:3})]);',
    );
    expect(order).toEqual(['1', '2', 'update_goal']);
    expect(result.terminateTurn).toBe(true);
  });

  // 【補足】スキル読み込みが失敗した場合、その modelOverride は採用せず（キー自体を付けない）、
  // 結果に内部構造（toolResults）も混ぜないことを確認する。
  it('does not retain failed skill loads or adopt their model override', async () => {
    const { run } = setup(
      ToolNames.SKILL,
      { error: new Error('failed'), modelOverride: 'wrong' },
      'not loaded',
    );
    const result = await run(
      "try { await tools.skill({skill: 'test'}); } catch {};",
    );
    expect(JSON.stringify(result.llmContent)).not.toContain('toolResults');
    expect(Object.hasOwn(result, 'modelOverride')).toBe(false);
  });
});
