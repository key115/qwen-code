/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildWorkflowSteeringNotice,
  type WorkflowContext,
  type WorkflowIntent,
} from './workflow-intent.js';
import { WorkflowModeContext } from './workflow-mode.js';

// 【補足】このファイルの役割: workflow-mode.ts の WorkflowModeContext を検証するユニットテスト。
// 「ワークフローモード」はセッション単位で Workflow ツールの利用を継続的に促す設定で、
// WorkflowModeContext は「いつモデルへ通知（<system-reminder>）を送るか」を管理する状態機械。
// - 有効化・無効化した直後に 1 回、その後は有効中 10 リクエストごとに「まだ有効」と再通知する
// - prepare() は通知文を組み立てるだけで状態を消費せず、実際に送信されたときに onModelRequestDispatched() で確定する
// - 状態が変わった後（revision が進んだ後）の古いコールバックは無視する
// 本体は packages/core/src/config/config.ts が Config ごとに 1 つ持ち、client.ts・ACP の Session.ts が
// prepareWorkflowMode() 経由で毎リクエスト前に呼ぶ。/resume や /branch 失敗時は snapshot/restoreSnapshot でロールバックする。

// 【補足】Workflow ツールが利用可能な状況を表すテスト用の文脈（prepare() に null を渡すと「利用不可」を意味する）。
const context: WorkflowContext = {
  surface: 'pointer',
  bridgeWorkflowTool: false,
  nameOnly: false,
};
// 【補足】ユーザーが "ultracode" キーワードを書いたときのキーワード由来リマインダー（workflow-intent.ts が作るものと同形）。
const keyword: WorkflowIntent = {
  trigger: 'ultracode',
  reminder: `<system-reminder>\n${buildWorkflowSteeringNotice('pointer', { trigger: 'ultracode' })}\n</system-reminder>`,
};

// 【補足】テスト用ヘルパー: 通知を準備し、そのままモデルへのリクエストが送信されたこととして確定させる。
// `intent: WorkflowIntent | null = null` はデフォルト引数（省略時 null）。
function dispatch(
  mode: WorkflowModeContext,
  intent: WorkflowIntent | null = null,
) {
  const prepared = mode.prepare(context, intent);
  prepared.onModelRequestDispatched?.();
  return prepared;
}

describe('session workflow mode notices', () => {
  // 【補足】記録の無い古いセッション（設定前に作られたもの）では、勝手に「オフ」通知を作らないこと。
  // キーワードがあればキーワードのリマインダーだけを返す。restore(false) で「オフ」が記録されて初めて、
  // 1 回だけ 'Workflow mode is off' を通知し、次のリクエストでは何も付けない。
  it('does not invent an exit for an old session without a record', () => {
    const mode = new WorkflowModeContext();
    expect(mode.prepare(context, null)).toEqual({ reminder: undefined });
    expect(mode.prepare(context, keyword)).toEqual({
      reminder: keyword.reminder,
    });
    expect(mode.hasContext()).toBe(false);
    mode.restore(false);
    expect(dispatch(mode).reminder).toContain('Workflow mode is off');
    expect(dispatch(mode).reminder).toBeUndefined();
  });

  // 【補足】2 点を確認する:
  // 1. prepare() を何度呼んでも（送信されなければ）通知は消費されず、毎回 'is enabled' が返る
  // 2. 送信を数えると、通知は 1・11・21 回目のリクエストに付く（通知の後 9 回は無通知）
  // ループ内では dispatch() の中と合わせて onModelRequestDispatched が 2 回呼ばれるが、実装の dispatched フラグにより
  // 同じ準備結果の確定は 1 回分としか数えられない。
  it('prepares without consuming and counts dispatches at turns 1, 11, 21', () => {
    const mode = new WorkflowModeContext();
    mode.setRequested(true);
    for (let index = 0; index < 4; index++) {
      expect(mode.prepare(context, null).reminder).toContain('is enabled');
    }
    const reminders: number[] = [];
    for (let turn = 1; turn <= 22; turn++) {
      const prepared = dispatch(mode);
      prepared.onModelRequestDispatched?.();
      if (prepared.reminder) reminders.push(turn);
    }
    expect(reminders).toEqual([1, 11, 21]);
  });

  // 【補足】すでに有効と記録されている状態で同じ値（true）を再設定しても、再通知の間隔（cadence）が
  // リセットされないこと。毎回 setRequested(true) しても 9 回は無通知で、10 回目に 'remains enabled' が付く。
  it('does not reset cadence for an already recorded identical request', () => {
    const mode = new WorkflowModeContext();
    mode.setRequested(true);
    dispatch(mode);
    for (let turn = 0; turn < 9; turn++) {
      mode.setRequested(true);
      expect(dispatch(mode).reminder).toBeUndefined();
    }
    expect(dispatch(mode).reminder).toContain('remains enabled');
  });

  // 【補足】送信前に有効→無効→有効と切り替えても 1 つの変更にまとめられること、
  // そして変更前に準備した古い結果の onModelRequestDispatched() は無視されること（通知済み扱いにならない）。
  // resetContext()（会話のリセット等で client.ts から呼ばれる）の前に準備した結果も同様に無効化され、
  // リセット後のリクエストで改めて 'is enabled' が通知される。
  it('coalesces unsent changes and retires prepared callbacks', () => {
    const mode = new WorkflowModeContext();
    mode.setRequested(true);
    const old = mode.prepare(context, null);
    mode.setRequested(false);
    mode.setRequested(true);
    old.onModelRequestDispatched?.();
    expect(dispatch(mode).reminder).toContain('is enabled');
    const beforeReset = mode.prepare(context, null);
    mode.resetContext();
    beforeReset.onModelRequestDispatched?.();
    expect(dispatch(mode).reminder).toContain('is enabled');
  });

  // 【補足】キーワードとモード通知が同時に必要な場合、<system-reminder> は 1 つにまとめ、モード通知が優先される
  // （キーワード文言 'includes the' は含まない）。モード通知が不要なリクエストでキーワードのリマインダーが送られると、
  // それも「通知した」とみなして再通知の間隔がリセットされる（その後 9 回は無通知）。
  // `entered.match(/<system-reminder>/g)` は正規表現 g フラグで全一致を配列で得る（件数で包みの数を数える）。
  it('has one envelope for keyword and mode, and refreshes the cadence', () => {
    const mode = new WorkflowModeContext();
    mode.setRequested(true);
    const entered = dispatch(mode, keyword).reminder!;
    expect(entered.match(/<system-reminder>/g)).toHaveLength(1);
    expect(entered).toContain('Workflow mode is enabled');
    expect(entered).not.toContain('includes the');
    for (let turn = 0; turn < 4; turn++) dispatch(mode);
    expect(dispatch(mode, keyword).reminder).toBe(keyword.reminder);
    for (let turn = 0; turn < 9; turn++) {
      expect(dispatch(mode).reminder).toBeUndefined();
    }
    expect(dispatch(mode).reminder).toContain('remains enabled');
  });

  // 【補足】モードを無効化したリクエストにキーワードがある場合、「オフ」通知とキーワードの案内を 1 つの
  // <system-reminder> にまとめて両方伝えること（無効化でキーワードによる依頼が消えないように）。
  it('keeps a valid keyword request when withdrawing persistent mode', () => {
    const mode = new WorkflowModeContext();
    mode.setRequested(true);
    dispatch(mode);
    mode.setRequested(false);
    const exit = dispatch(mode, keyword).reminder!;
    expect(exit.match(/<system-reminder>/g)).toHaveLength(1);
    expect(exit).toContain('Workflow mode is off');
    expect(exit).toContain('includes the "ultracode" keyword');
    expect(mode.hasContext()).toBe(false);
  });

  // 【補足】Workflow ツールが一時的に使えなくなった（context が null）場合:
  // 1. 'temporarily unavailable' を 1 回通知する
  // 2. ユーザーの「有効」設定自体（requested）は保持される
  // 3. 使えない間は再通知しない
  // 4. 再び使えるようになったら 'is enabled' を改めて通知する
  it('preserves requested on across availability loss and re-enters', () => {
    const mode = new WorkflowModeContext();
    mode.restore(true);
    dispatch(mode);
    const pause = mode.prepare(null, null);
    expect(pause.reminder).toContain('temporarily unavailable');
    pause.onModelRequestDispatched?.();
    expect(mode.getRequested()).toBe(true);
    expect(mode.prepare(null, null).reminder).toBeUndefined();
    expect(dispatch(mode).reminder).toContain('is enabled');
  });

  // 【補足】モード通知の文面も文脈に応じて変わること:
  // - nameOnly（保存済みワークフローの実行のみ許可）ならスクリプトを書かせず、作成スキルの読み込みも促さない
  // - Workflow ツールが ToolSearch の背後に隠れている場合は workflow-authoring スキルと tool_search の使い方を案内する
  it('preserves the authoring surface and name-only restriction', () => {
    const mode = new WorkflowModeContext();
    mode.setRequested(true);
    const named = mode.prepare({ ...context, nameOnly: true }, null).reminder!;
    expect(named).toContain('do not write a workflow script');
    expect(named).not.toContain('load the');
    const bridged = mode.prepare(
      {
        ...context,
        surface: 'pointer-via-tool-search',
        bridgeWorkflowTool: true,
      },
      null,
    ).reminder!;
    expect(bridged).toContain('workflow-authoring');
    expect(bridged).toContain('tool_search');
  });

  // 【補足】セッション切り替え失敗時のロールバック（config.ts の restoreWorkflowModeState() 経由）を想定:
  // snapshot() で保存 → 別状態へ restore → restoreSnapshot() で戻すと、状態が完全に一致し、
  // 切り替え前に準備した古いコールバックは無視されること。
  it('restores a rollback snapshot without accepting pre-switch callbacks', () => {
    const mode = new WorkflowModeContext();
    mode.setRequested(true);
    dispatch(mode);
    const snapshot = mode.snapshot();
    const old = mode.prepare(context, keyword);
    mode.restore(false);
    mode.restoreSnapshot(snapshot);
    old.onModelRequestDispatched?.();
    expect(mode.snapshot()).toEqual(snapshot);
    expect(dispatch(mode).reminder).toBeUndefined();
  });
});
