/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: live モード（実モデル）でケースを 1 回（1 トライアル）実行し、
// 結果を CaseResult にまとめる。live.test.ts から、モデル × ケース × トライアルの数だけ呼ばれる。
// ケースの起動や駆動が途中で失敗しても例外を外へ投げず、`<ケース名>.harness` という fail チェックとして
// 記録する。これにより後続のケースも実行され、それまでの結果もレポートに残る（live-case.test.ts で検証）。
import {
  startAcceptanceEnv,
  type AcceptanceEnv,
  type LiveModel,
} from './harness.js';
import type { CaseResult, CheckResult } from './report.js';
import { toolUse } from './tool-use.js';

// 【補足】引数: model = 接続する実モデル、name = ケース名（bill / checklist / form / comparator）、
// trial = トライアル番号、drive = ケース本体（cases.ts の runXxx）を呼んでチェック結果を返す関数。
// 戻り値の calledTool / viewErrors は、記録されたメインリクエストから tool-use.ts の toolUse() で集計する。
export async function runLiveCase(
  model: LiveModel,
  name: string,
  trial: number,
  drive: (env: AcceptanceEnv) => Promise<CheckResult[]>,
): Promise<CaseResult> {
  let env: AcceptanceEnv | undefined;
  let checks: CheckResult[] = [];
  let error: string | undefined;
  try {
    env = await startAcceptanceEnv({
      mode: { kind: 'live', model },
      cardTimeoutMs: 15 * 60 * 1000,
    });
    checks = await drive(env);
  } catch (caught) {
    // 【補足】レポートの 1 セルに収めるため、エラーメッセージは 1 行目だけを残す。
    // 失敗時の画面はスクリーンショットとして保存し、後から診断できるようにする。
    error = String(caught instanceof Error ? caught.message : caught).split(
      '\n',
    )[0];
    await env?.screenshot(`${name}-failure`);
  } finally {
    await env?.close();
  }
  const { calledTool, viewErrors } = toolUse(env?.mainRequests() ?? []);
  if (error) {
    checks.push({
      id: `${name}.harness`,
      covers: '—',
      status: 'fail',
      detail: error,
    });
  }
  const firstCardMs = env?.firstCardMs;
  return {
    case: name,
    model: model.label,
    trial,
    calledTool,
    viewErrors,
    secondsToFirstCard:
      firstCardMs === undefined ? undefined : Math.round(firstCardMs / 1000),
    checks,
  };
}
