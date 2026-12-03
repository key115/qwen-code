/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Config.getGoalManager()（./config.ts）と、Goal（ゴール）機能の各部品の結び付きを検証するテスト。
// Goal 機能とは、ユーザーが設定した目標（objective）が達成されるまでエージェントを自動で継続させる仕組みで、
// - GoalManager: セッションごとの Goal の状態を保持し、<プロジェクト状態ディレクトリ>/goals/<セッションID>.json に永続化する
// - Goal 用ツール（CreateGoalTool / GetGoalTool / UpdateGoalTool）: モデルが Goal を作成・参照・更新する
// - Stop フック（goal/registerGoalHooks.ts）: ターン終了時に Goal が未達なら 'deny'（終了を拒否して継続）、達成済みなら 'allow' を返す
// - getGoalStateAttachment(): 現在の Goal をプロンプトに添付する
// これらが常に「自分を作った Config」（＝そのセッション）の GoalManager を参照し、別セッションと混ざらないことを確認する。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { makeFakeConfig } from '../test-utils/config.js';
import { setConfigHomeDirOverride } from '../utils/paths.js';
import { Storage } from './storage.js';
import { getGoalStateAttachment } from '../attachments/generators/goal-generators.js';
import { getGoalHooksConfiguration } from '../goal/registerGoalHooks.js';
import { HookEventName, HookType } from '../hooks/types.js';
import {
  CreateGoalTool,
  GetGoalTool,
  UpdateGoalTool,
} from '../tools/goalTools.js';

describe('Config.getGoalManager', () => {
  let configHome: string;

  // 【補足】各テストで一時ディレクトリを設定ホームとして使い（setConfigHomeDirOverride）、実ユーザーのホームを汚さないようにする。
  beforeEach(() => {
    configHome = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-manager-'));
    setConfigHomeDirOverride(configHome);
  });

  afterEach(() => {
    setConfigHomeDirOverride(undefined);
    fs.rmSync(configHome, { recursive: true, force: true });
  });

  // 【補足】指定セッションの Goal ファイルのパスを返すヘルパー。
  const goalFile = (sessionId: string) =>
    path.join(Storage.getProjectStateDir(), 'goals', `${sessionId}.json`);

  // 【補足】Config がまだ無い状態（undefined）では添付は空で、goals ディレクトリも作られない（不要なファイルを作らない）ことを確認する。
  it('skips attachments before a Config exists without creating session files', () => {
    expect(getGoalStateAttachment(undefined)).toEqual([]);
    expect(
      fs.existsSync(path.join(Storage.getProjectStateDir(), 'goals')),
    ).toBe(false);
  });

  // 【補足】セッション A のツール・フックを作った後にセッション B の Config を作っても、A の部品は A の GoalManager を使い続けることを確認する。
  // 手順:
  // 1. A のツールで Goal を作成・参照し、A と B の添付がそれぞれ自分の Goal を示すことを確認
  // 2. A の Stop フックは Goal 未達なので 'deny'（継続）を返し、A の使用ターン数だけが増える
  // 3. A の Goal を complete に更新すると Stop フックは 'allow' を返し、A の Goal は消えるが B の Goal は有効なまま
  // 4. /clear 相当（同じ Config でセッション ID を 'session-c' に変更）の後は、既存のツール・フックも新しい GoalManager を使う
  it('keeps tools, attachments and registered Stop hooks on their owning Config', async () => {
    const a = makeFakeConfig({ sessionId: 'session-a' });
    const createA = new CreateGoalTool(a);
    const readA = new GetGoalTool(a);
    const updateA = new UpdateGoalTool(a);
    const hook = getGoalHooksConfiguration(a)[HookEventName.Stop]![0].hooks[0];
    if (hook.type !== HookType.Runtime)
      throw new Error('Expected a runtime hook');

    // Constructing B must not disturb A: A's consumers continue using A,
    // including tools and hooks created before B existed.
    //
    // 日本語
    // B を作っても A を乱してはならない。A の利用側（B より前に作られたツールやフックを含む）は引き続き A を使う。
    const b = makeFakeConfig({ sessionId: 'session-b' });
    b.getGoalManager().setGoal({ objective: 'Goal of B' });
    const signal = new AbortController().signal;
    await createA.build({ objective: 'Goal of A' }).execute(signal);
    expect((await readA.build({}).execute(signal)).llmContent).toContain(
      'Goal of A',
    );
    expect(getGoalStateAttachment(a)[0].objective).toBe('Goal of A');
    expect(getGoalStateAttachment(b)[0].objective).toBe('Goal of B');

    const input = {
      session_id: 'session-a',
      transcript_path: '',
      cwd: process.cwd(),
      hook_event_name: 'Stop',
    };
    expect((await hook.action(input, { signal }))?.decision).toBe('deny');
    expect(a.getGoalManager().getGoal()?.turnsUsed).toBe(1);
    expect(b.getGoalManager().getGoal()?.turnsUsed).toBe(0);
    await updateA.build({ status: 'complete' }).execute(signal);
    expect((await hook.action(input, { signal }))?.decision).toBe('allow');
    expect(a.getGoalManager().getGoal()).toBeNull();
    expect(b.getGoalManager().isGoalActive).toBe(true);

    // /clear reuses Config: retained tools/hooks resolve the new manager when
    // their next invocation begins instead of caching the previous instance.
    //
    // 日本語
    // /clear は Config を再利用する。保持されたツール／フックは、以前のインスタンスをキャッシュせず、
    // 次の呼び出しを開始するときに新しい GoalManager を解決する。
    const createC = createA.build({ objective: 'Goal of C' });
    a.setSessionId('session-c');
    await createC.execute(signal);
    expect((await readA.build({}).execute(signal)).llmContent).toContain(
      'Goal of C',
    );
    await hook.action({ ...input, session_id: 'session-c' }, { signal });
    expect(a.getGoalManager().getGoal()?.turnsUsed).toBe(1);
    expect(b.getGoalManager().getGoal()?.objective).toBe('Goal of B');
    expect(fs.existsSync(goalFile('session-c'))).toBe(true);
    expect(fs.existsSync(goalFile('unknown'))).toBe(false);
  });

  // 【補足】セッション ID が変わるまでは同じ GoalManager を返し（toBe で同一参照を確認）、変わると新しい空の GoalManager になること、
  // 各セッションの Goal が別々のファイルに保存され、前のセッションのファイルは上書きされないことを確認する。
  it('reuses the manager until the session changes and persists each goal in its own file', () => {
    const config = makeFakeConfig({ sessionId: 'session-a' });
    const before = config.getGoalManager();
    expect(config.getGoalManager()).toBe(before);
    expect(before.sessionId).toBe('session-a');
    before.setGoal({ objective: 'Goal of A' });
    expect(fs.existsSync(goalFile('session-a'))).toBe(true);

    config.setSessionId('session-b');
    const after = config.getGoalManager();

    expect(after).not.toBe(before);
    expect(after.sessionId).toBe('session-b');
    expect(after.getGoal()).toBeNull();

    after.setGoal({ objective: 'Goal of B' });

    expect(fs.existsSync(goalFile('session-b'))).toBe(true);
    expect(
      JSON.parse(fs.readFileSync(goalFile('session-a'), 'utf-8')).objective,
    ).toBe('Goal of A');
    expect(
      JSON.parse(fs.readFileSync(goalFile('session-b'), 'utf-8')).objective,
    ).toBe('Goal of B');
  });
});
