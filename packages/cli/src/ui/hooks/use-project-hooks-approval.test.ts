/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import { useProjectHooksApproval } from './use-project-hooks-approval.js';
import { ProjectHooksApprovalChoice } from '../components/hooks/ProjectHooksApprovalDialog.js';
import { appEvents, AppEvent } from '../../utils/events.js';
import { MessageType } from '../types.js';
import {
  HOOK_APPROVALS_FILENAME,
  getProjectHooksForApproval,
  loadHookApprovals,
  resetHookApprovalsForTesting,
} from '../../config/hook-approvals.js';

// 【補足】このファイルの役割: useProjectHooksApproval（use-project-hooks-approval.ts）の単体テスト。
// このフックは AppContainer.tsx などから呼ばれ、ワークスペースの `.qwen/settings.json` に書かれた
// 「プロジェクトフック」（イベント時に任意のシェルコマンドを実行する仕組み）を有効にしてよいか
// ユーザーに確認するダイアログを制御する。clone しただけのリポジトリにコマンドを勝手に実行させない
// ためのセキュリティ上の関門。
// 承認状態は hook-approvals.ts が JSON ファイルに永続化するが、テストでは環境変数
// QWEN_CODE_HOOK_APPROVALS_PATH で一時ディレクトリ内のファイルに向け、実ファイル I/O で検証する。
// 検証項目: ダイアログの開閉条件、承認/拒否/保留（DISMISS）ごとの保存内容と後続処理、
// 保存失敗時の扱い、イベントによる再評価。
describe('useProjectHooksApproval', () => {
  let dir: string;
  let pending: boolean;
  let rejected: boolean;
  let reload: ReturnType<typeof vi.fn>;
  let gateAtReload: boolean[];
  let configWarnings: string[];
  // 【補足】状態変数の意味:
  // - pending: Config 上の「プロジェクトフック承認待ち（ゲート中）」フラグ
  // - rejected: setProjectHooksPendingApproval の第 2 引数（拒否済みとして記録したか）
  // - gateAtReload: フック再読み込み（reload）が呼ばれた時点の pending 値の記録。順序検証に使う
  // - configWarnings: フックシステムが返す設定警告の一覧
  // hooks は承認対象となるプロジェクトフック定義の例（セッション開始時に ./setup.sh を実行）。
  const hooks = {
    SessionStart: [{ hooks: [{ type: 'command', command: './setup.sh' }] }],
  };

  // 【補足】フックが使う Config のメソッドだけを持つモックを作る。
  // getWorkingDir を承認ファイルとは別の場所にしているのは、作業ディレクトリと設定ファイルの
  // 場所が一致することを前提にしていないかの確認と思われる（【推測】）。
  const makeConfig = (): Config => {
    gateAtReload = [];
    reload = vi.fn(() => {
      gateAtReload.push(pending);
      return Promise.resolve();
    });
    return {
      isProjectHooksPendingApproval: () => pending,
      setProjectHooksPendingApproval: (value: boolean, rej = false) => {
        pending = value;
        rejected = rej;
      },
      getWorkingDir: () => path.join(dir, 'elsewhere'),
      getHookSystem: () => ({
        reload,
        getConfigWarnings: () => configWarnings,
      }),
    } as unknown as Config;
  };
  // 【補足】LoadedSettings のモック。承認のキー（ハッシュ）はワークスペース設定のパスとフック定義の
  // 内容から計算されるため（getProjectHooksForApproval）、workspace.path と originalSettings を持たせる。
  const makeSettings = (projectHooks: Record<string, unknown> | undefined) =>
    ({
      merged: {},
      getProjectHooks: () => projectHooks,
      workspace: {
        path: path.join(dir, '.qwen', 'settings.json'),
        originalSettings: { hooks: projectHooks },
      },
    }) as unknown as LoadedSettings;

  // 【補足】テストごとに一時ディレクトリを作り、承認ファイルの保存先を環境変数で差し替える。
  // resetHookApprovalsForTesting() は hook-approvals.ts 内のキャッシュを消し、前のテストの状態を持ち越さない。
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'use-hooks-approval-'));
    process.env['QWEN_CODE_HOOK_APPROVALS_PATH'] = path.join(
      dir,
      HOOK_APPROVALS_FILENAME,
    );
    resetHookApprovalsForTesting();
    pending = true;
    rejected = false;
    configWarnings = [];
  });

  afterEach(() => {
    delete process.env['QWEN_CODE_HOOK_APPROVALS_PATH'];
    resetHookApprovalsForTesting();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 【補足】Config がゲートしていない（承認不要と判断済み）ならダイアログは開かない。
  it('is closed when the config does not gate the project hooks', () => {
    pending = false;
    const config = makeConfig();
    const settings = makeSettings(hooks);
    const { result } = renderHook(() =>
      useProjectHooksApproval(config, settings),
    );
    expect(result.current.isProjectHooksApprovalDialogOpen).toBe(false);
  });

  // 【補足】承認待ちの間はダイアログが開き、フックごとに「イベント名  コマンド」の 1 行が表示用に作られる。
  it('opens with one line per hook while the decision is pending', () => {
    const config = makeConfig();
    const settings = makeSettings(hooks);
    const { result } = renderHook(() =>
      useProjectHooksApproval(config, settings),
    );
    expect(result.current.isProjectHooksApprovalDialogOpen).toBe(true);
    expect(result.current.pendingProjectHooks?.lines).toEqual([
      'SessionStart  ./setup.sh',
    ]);
  });

  // 【補足】同じフック定義を以前に拒否済み（承認ファイルに 'rejected' が保存済み）なら、起動のたびに
  // 尋ね直さない。
  it('does not re-prompt a settled rejection', async () => {
    const config = makeConfig();
    const settings = makeSettings(hooks);
    await loadHookApprovals().setState(
      getProjectHooksForApproval(settings)!,
      'rejected',
    );
    const { result } = renderHook(() =>
      useProjectHooksApproval(config, settings),
    );
    expect(result.current.isProjectHooksApprovalDialogOpen).toBe(false);
  });

  // 【補足】選択肢ごとに「フックを読み込まなかった」旨の INFO を出すかを検証する。
  // 承認・拒否は明確な決定なので通知不要、DISMISS（保留して閉じる）のときだけ
  // 「プロジェクトフックは読み込まれなかった」と知らせる（黙って無効のままだと気付けないため）。
  it.each([
    [ProjectHooksApprovalChoice.APPROVE, false],
    [ProjectHooksApprovalChoice.REJECT, false],
    [ProjectHooksApprovalChoice.DISMISS, true],
  ])('on %s, notes withheld hooks: %s', async (choice, notes) => {
    const addInfo = vi.fn();
    const config = makeConfig();
    const settings = makeSettings(hooks);
    const { result } = renderHook(() =>
      useProjectHooksApproval(config, settings, addInfo),
    );
    await act(() => result.current.handleProjectHooksApprovalSelect(choice));
    expect(addInfo).toHaveBeenCalledTimes(notes ? 1 : 0);
    if (notes) {
      expect(addInfo).toHaveBeenCalledWith({
        type: MessageType.INFO,
        text: expect.stringContaining('were not loaded'),
      });
    }
  });

  // 【補足】承認時の処理を検証する: (1) ゲート解除（pending=false）、(2) フック再読み込み、
  // (3) 承認ファイルに 'approved' を保存、(4) ダイアログを閉じる。
  // gateAtReload が [false] であることで「ゲート解除 → reload」の順序を確認している。
  // 保存の確認前に resetHookApprovalsForTesting() でキャッシュを消し、ディスクから読み直している。
  it('approve persists, un-gates the session, reloads the hooks and closes', async () => {
    const config = makeConfig();
    const settings = makeSettings(hooks);
    const { result } = renderHook(() =>
      useProjectHooksApproval(config, settings),
    );
    await act(() =>
      result.current.handleProjectHooksApprovalSelect(
        ProjectHooksApprovalChoice.APPROVE,
      ),
    );
    expect(result.current.isProjectHooksApprovalDialogOpen).toBe(false);
    expect(pending).toBe(false);
    // Un-gated first, or the reload would leave the approved hooks out.
    // 先にゲートを解除しておかないと、再読み込みで承認したフックが除外されたままになる。
    expect(gateAtReload).toEqual([false]);
    resetHookApprovalsForTesting();
    expect(
      loadHookApprovals().getState(getProjectHooksForApproval(settings)!),
    ).toBe('approved');
  });

  // 【補足】承認後の reload で新たに発生した警告（例: 一部のフックがスキップされた）だけを
  // WARNING として 1 回表示する。reload 前から存在した警告は重複表示しない（差分のみ）。
  it('shows newly loaded hook warnings after approval', async () => {
    const addNotice = vi.fn();
    const config = makeConfig();
    const settings = makeSettings(hooks);
    configWarnings = ['existing warning'];
    reload.mockImplementationOnce(async () => {
      configWarnings = [...configWarnings, 'project hook was skipped'];
    });
    const { result } = renderHook(() =>
      useProjectHooksApproval(config, settings, addNotice),
    );

    await act(() =>
      result.current.handleProjectHooksApprovalSelect(
        ProjectHooksApprovalChoice.APPROVE,
      ),
    );
    expect(addNotice).toHaveBeenCalledExactlyOnceWith({
      type: MessageType.WARNING,
      text: 'project hook was skipped',
    });
  });

  // 【補足】拒否時はゲートを維持（pending=true のまま rejected=true）し、reload もせず、
  // 'rejected' を保存してダイアログを閉じる。
  it('reject persists the rejection, keeps the gate and closes', async () => {
    const config = makeConfig();
    const settings = makeSettings(hooks);
    const { result } = renderHook(() =>
      useProjectHooksApproval(config, settings),
    );
    await act(() =>
      result.current.handleProjectHooksApprovalSelect(
        ProjectHooksApprovalChoice.REJECT,
      ),
    );
    expect(result.current.isProjectHooksApprovalDialogOpen).toBe(false);
    expect(pending).toBe(true);
    expect(rejected).toBe(true);
    expect(reload).not.toHaveBeenCalled();
    resetHookApprovalsForTesting();
    expect(
      loadHookApprovals().getState(getProjectHooksForApproval(settings)!),
    ).toBe('rejected');
  });

  // 【補足】承認ファイルのパスに同名のディレクトリを作っておき、書き込みを意図的に失敗させる。
  // 保存できない場合は安全側に倒し、承認を選んでもフックは無効のまま（ゲート維持・reload なし）で、
  // 「保存できなかった」旨を通知する。保存せずに有効化すると、次回起動時の判断と食い違うため。
  it('keeps the hooks withheld and says so when the decision cannot be saved', async () => {
    fs.mkdirSync(path.join(dir, HOOK_APPROVALS_FILENAME));
    const addInfo = vi.fn();
    const config = makeConfig();
    const settings = makeSettings(hooks);
    const { result } = renderHook(() =>
      useProjectHooksApproval(config, settings, addInfo),
    );
    await act(() =>
      result.current.handleProjectHooksApprovalSelect(
        ProjectHooksApprovalChoice.APPROVE,
      ),
    );
    expect(pending).toBe(true);
    expect(reload).not.toHaveBeenCalled();
    expect(addInfo).toHaveBeenCalledWith({
      type: MessageType.INFO,
      text: expect.stringContaining('could not be saved'),
    });
  });

  // 【補足】通知用コールバック（addNotice）が再レンダーで別の関数になっても、選択ハンドラーの参照は
  // 変わらないことを確認する（useCallback の依存を安定させる設計）。参照が変わるとダイアログ側が
  // 不要に再レンダーされたり、処理中のハンドラーが入れ替わったりする。
  it('keeps one select handler across a new notice callback', () => {
    const config = makeConfig();
    const settings = makeSettings(hooks);
    const { result, rerender } = renderHook(
      ({ addNotice }: { addNotice: ReturnType<typeof vi.fn> }) =>
        useProjectHooksApproval(config, settings, addNotice),
      { initialProps: { addNotice: vi.fn() } },
    );
    const before = result.current.handleProjectHooksApprovalSelect;
    rerender({ addNotice: vi.fn() });
    expect(result.current.handleProjectHooksApprovalSelect).toBe(before);
  });

  // 【補足】DISMISS は決定を保存しない（状態は 'pending' のまま）ので、次回起動時に再び尋ねる。
  it('dismiss closes without storing a decision, so the next start asks again', async () => {
    const config = makeConfig();
    const settings = makeSettings(hooks);
    const { result } = renderHook(() =>
      useProjectHooksApproval(config, settings),
    );
    await act(() =>
      result.current.handleProjectHooksApprovalSelect(
        ProjectHooksApprovalChoice.DISMISS,
      ),
    );
    expect(result.current.isProjectHooksApprovalDialogOpen).toBe(false);
    expect(pending).toBe(true);
    resetHookApprovalsForTesting();
    expect(
      loadHookApprovals().getState(getProjectHooksForApproval(settings)!),
    ).toBe('pending');
  });

  // 【補足】DISMISS 後、同じセッション中は同じフック定義で再表示しないが、定義の内容が変わったら
  // （別のコマンドになったら）改めて尋ねることを確認する。
  // originalSettings を getter にして、current.hooks の書き換えが即座に反映されるようにしている。
  // AppEvent.ProjectHooksPendingApprovalChanged は `/hooks` での再読み込みなどで発行されるイベント。
  it('stays dismissed for the session until the block changes', async () => {
    const config = makeConfig();
    const current = { hooks: hooks as Record<string, unknown> };
    const settings = {
      merged: {},
      getProjectHooks: () => current.hooks,
      workspace: {
        path: path.join(dir, '.qwen', 'settings.json'),
        get originalSettings() {
          return { hooks: current.hooks };
        },
      },
    } as unknown as LoadedSettings;
    const { result } = renderHook(() =>
      useProjectHooksApproval(config, settings),
    );
    await act(() =>
      result.current.handleProjectHooksApprovalSelect(
        ProjectHooksApprovalChoice.DISMISS,
      ),
    );
    // A `/hooks` reload of the same block must not re-open it.
    // 同じ定義のまま `/hooks` で再読み込みされても、ダイアログを開き直してはならない。
    act(() => {
      appEvents.emit(AppEvent.ProjectHooksPendingApprovalChanged);
    });
    expect(result.current.isProjectHooksApprovalDialogOpen).toBe(false);
    act(() => {
      current.hooks = {
        SessionStart: [{ hooks: [{ type: 'command', command: './other.sh' }] }],
      };
      appEvents.emit(AppEvent.ProjectHooksPendingApprovalChanged);
    });
    expect(result.current.isProjectHooksApprovalDialogOpen).toBe(true);
  });

  // 【補足】最初はゲートされていなくても、再読み込みで承認待ちになったことがイベントで通知されたら
  // ダイアログを開く（マウント時の判定だけで終わらない）ことを確認する。
  it('re-evaluates when a hooks reload leaves the block pending', () => {
    pending = false;
    const config = makeConfig();
    const settings = makeSettings(hooks);
    const { result } = renderHook(() =>
      useProjectHooksApproval(config, settings),
    );
    expect(result.current.isProjectHooksApprovalDialogOpen).toBe(false);
    act(() => {
      pending = true;
      appEvents.emit(AppEvent.ProjectHooksPendingApprovalChanged);
    });
    expect(result.current.isProjectHooksApprovalDialogOpen).toBe(true);
  });
});
