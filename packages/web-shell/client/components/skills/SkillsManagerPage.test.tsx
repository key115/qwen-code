/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonWorkspaceSkillStatus } from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonCapabilities } from '@qwen-code/sdk/daemon';

// 【補足】このファイルの役割: スキル管理画面（./SkillsManagerPage.tsx）の結合テスト。
// 画面はスキル一覧の表示・絞り込み、スキルの有効/無効切り替え（ワークスペース設定への書き込み）、
// ZIP からのインストール（SkillInstallDialog 経由）、選択スキルをチャットで参照する「Reference skill」を担う。
// デーモンとの通信フック（useConnection / useSkills / useWorkspace）はモックに置き換え、テストごとに
// 戻り値（接続中のワークスペース・スキル一覧・デーモンの対応機能など）を書き換えて挙動を検証する。
// 主な検証観点:
// 1. ワークスペース/クライアントの切り替え後に、切り替え前の非同期処理の結果（通知）を表示しないこと
// 2. 設定書き込み時に clientId を渡すのは「現在のセッションと同じワークスペース」を操作するときだけ
// 3. 別ワークスペースのスキルは現在のセッションから実行（参照）できないこと
// 4. 上位スコープの設定でロックされたスキルなど、切り替えても有効にならない場合の案内文

// 【補足】act() を使うテスト環境だと React に伝えて警告を抑える。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】モックが返す可変の状態。vi.hoisted() で作るので vi.mock() のファクトリから参照できる。
// - connectionState: 現在の接続（クライアント ID、チャット中のセッション ID、セッションのワークスペース）
// - skillsState: useSkills() の戻り値（スキル一覧と、有効化 setEnabled・設定再読込 reloadConfig・
//   ランタイム反映 ensureRuntime・インストール install/installArchive 等の操作モック）。
//   configSkills は設定ファイル上のスキル一覧（未指定なら skills と同じものを使う）
// - workspaceState: useWorkspace() の戻り値（管理対象ワークスペース、API クライアント、デーモンの対応機能）
//   capabilities.features に 'workspace_skill_settings_toggle' 等があると、その機能が UI で有効になる
const { connectionState, skillsState, workspaceState } = vi.hoisted(() => ({
  connectionState: {
    current: {
      clientId: 'client-1',
      sessionId: undefined as string | undefined,
      workspaceCwd: '/workspace/demo' as string | undefined,
    },
  },
  skillsState: {
    current: {
      status: undefined,
      skills: [] as DaemonWorkspaceSkillStatus[],
      configSkills: undefined as DaemonWorkspaceSkillStatus[] | undefined,
      loading: false,
      error: undefined,
      ensureRuntime: vi.fn().mockResolvedValue(undefined),
      reload: vi.fn(),
      reloadConfig: vi.fn(),
      setEnabled: vi.fn(),
      install: vi.fn(),
      installArchive: vi.fn(),
      lookupInstallAttempt: vi.fn(),
      remove: vi.fn(),
    },
  },
  workspaceState: {
    current: {
      workspaceCwd: '/workspace/demo',
      client: {},
      capabilities: {
        features: ['workspace_skill_settings_toggle'],
        limits: undefined as DaemonCapabilities['limits'],
      },
    },
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => connectionState.current,
  useSkills: () => ({
    ...skillsState.current,
    configStatus: {
      skills: skillsState.current.configSkills ?? skillsState.current.skills,
    },
  }),
  useWorkspace: () => workspaceState.current,
}));

// 【補足】vi.mock() を確実に先に効かせるため、テスト対象はトップレベル await の動的 import で読み込む。
const { SkillsManagerPage } = await import('./SkillsManagerPage');
const { I18nProvider } = await import('../../i18n');

let container: HTMLDivElement;
let root: Root;

// 【補足】画面操作のヘルパー:
// - renderPage: 画面を（再）描画する。workspaceCwd を渡すと、そのワークスペースを管理対象に選んだ状態になる
//   （省略時は useWorkspace() のワークスペース）。同じ root への再描画なので props 変更の再現にも使う
// - openSkill: 一覧のスキル行（aria-label がスキル名）をクリックして詳細を開く
// - openDisabledSkill: 状態フィルタを「Disabled」に切り替えてから無効スキルを開く
// - selectSkillAction: 操作メニュー（Radix のドロップダウン。pointerdown で開く）から項目を選ぶ。
//   Promise.resolve() を 2 回待つのは、クリック後の非同期処理（setEnabled → reloadConfig）を進めるため
// - runButton: 「Reference skill」（スキルをチャットで参照する）ボタンを探す
async function renderPage(
  workspaceCwd?: string,
  onUseSkill = vi.fn(),
): Promise<void> {
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <SkillsManagerPage
          onClose={vi.fn()}
          onUseSkill={onUseSkill}
          workspaceCwd={workspaceCwd}
        />
      </I18nProvider>,
    );
  });
}

async function openSkill(name: string): Promise<void> {
  const skill = container.querySelector<HTMLElement>(`[aria-label="${name}"]`);
  expect(skill).not.toBeNull();
  await act(async () => {
    skill!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

async function openDisabledSkill(name: string): Promise<void> {
  const statusFilter = container.querySelector<HTMLElement>(
    '[aria-label="Filter skills by status"]',
  );
  expect(statusFilter).not.toBeNull();
  await act(async () => {
    statusFilter!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  const disabledOption = Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="option"]'),
  ).find((item) => item.textContent?.trim() === 'Disabled');
  expect(disabledOption).toBeDefined();
  await act(async () => {
    disabledOption!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });

  const skill = container.querySelector<HTMLElement>(`[aria-label="${name}"]`);
  expect(skill).not.toBeNull();
  await act(async () => {
    skill!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

async function selectSkillAction(action = 'Enable'): Promise<void> {
  const actions = container.querySelector<HTMLElement>(
    '[data-testid="skill-actions"]',
  );
  expect(actions).not.toBeNull();
  await act(async () => {
    actions!.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  });
  const item = Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent?.trim() === action);
  expect(item).toBeDefined();
  await act(async () => {
    item!.click();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function runButton(): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === 'Reference skill',
  );
}

// 【補足】各テストの前に、描画先を作り直し、モックの状態と戻り値を既定値に戻す
// （setEnabled は既定で { changed: true }＝設定が変更された、を返す）。
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  skillsState.current.status = undefined;
  skillsState.current.skills = [];
  skillsState.current.configSkills = undefined;
  skillsState.current.loading = false;
  skillsState.current.error = undefined;
  skillsState.current.ensureRuntime.mockReset().mockResolvedValue(undefined);
  skillsState.current.reload.mockReset();
  skillsState.current.reloadConfig.mockReset().mockResolvedValue(undefined);
  skillsState.current.setEnabled.mockReset().mockResolvedValue({
    changed: true,
  });
  skillsState.current.install.mockReset();
  skillsState.current.installArchive.mockReset();
  skillsState.current.lookupInstallAttempt.mockReset();
  skillsState.current.remove.mockReset();
  workspaceState.current.capabilities.features = [
    'workspace_skill_settings_toggle',
  ];
  workspaceState.current.capabilities.limits = undefined;
  connectionState.current.sessionId = undefined;
  connectionState.current.workspaceCwd = '/workspace/demo';
  workspaceState.current.client = {};
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('SkillsManagerPage', () => {
  // 【補足】画面の「Upload」からインストールダイアログを開き、ZIP タブで指定サイズの ZIP を選んで送信する
  // ヘルパー。サイズは defineProperty で偽装する。送信した File を返す。
  async function uploadArchive(size: number, workspaceCwd?: string) {
    await renderPage(workspaceCwd);
    const open = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Upload',
    );
    expect(open).toBeDefined();
    await act(async () => open!.click());
    const dialog = document.querySelector('[role="dialog"]')!;
    const tab = Array.from(dialog.querySelectorAll('[role="tab"]')).find(
      (item) => item.textContent === 'ZIP',
    );
    await act(async () =>
      tab!.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      ),
    );
    const file = new File(['zip'], 'demo.zip', { type: 'application/zip' });
    Object.defineProperty(file, 'size', { value: size });
    const input = dialog.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, 'files', { value: [file] });
    await act(async () =>
      input.dispatchEvent(new Event('change', { bubbles: true })),
    );
    const submit = Array.from(dialog.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Upload',
    );
    await act(async () => submit!.click());
    return file;
  }

  // 【補足】デーモンが 'skill_archive_install' 機能と上限（10 MiB）を公表していれば、それがダイアログに渡り、
  // 上限超過の ZIP は送信せずに弾かれること（画面 → ダイアログへの受け渡しの検証）。
  it('passes native capabilities and their advertised limit into the install dialog', async () => {
    workspaceState.current.capabilities.features = [
      'workspace_skill_manage',
      'skill_archive_install',
    ];
    workspaceState.current.capabilities.limits = {
      maxSkillArchiveBytes: 10 * 1024 * 1024,
    };
    await uploadArchive(12 * 1024 * 1024);
    expect(document.body.textContent).toContain('10 MiB compressed limit');
    expect(skillsState.current.installArchive).not.toHaveBeenCalled();
    expect(skillsState.current.install).not.toHaveBeenCalled();
  });

  // 【補足】インストールは確定したが、ランタイムへの反映（activation）で警告が出た場合も「成功」として扱う。
  // 警告の出どころは 2 通り: client = 画面側の ensureRuntime({throwOnError:true}) が失敗、
  // daemon = デーモンの結果に activationWarning が付く。どちらも「成功しました」＋「反映に失敗」と表示し、
  // 旧方式の install や試行照会（lookupInstallAttempt）は呼ばない。
  // ensureRuntime は描画時に 1 回、インストール後に throwOnError 付きで 1 回の計 2 回呼ばれる。
  // 別ワークスペースに切り替えたら、前のワークスペースの通知は消えること。
  it.each(['client', 'daemon'])(
    'keeps a confirmed archive installation successful with a %s activation warning',
    async (source) => {
      workspaceState.current.capabilities.features = [
        'workspace_skill_manage',
        'skill_archive_install',
      ];
      skillsState.current.installArchive.mockResolvedValue({
        skillName: 'demo',
        scope: 'workspace',
        attemptId: 'attempt',
        archiveSha256: 'a'.repeat(64),
        ...(source === 'daemon'
          ? { activationWarning: 'runtime unavailable' }
          : {}),
      });
      skillsState.current.ensureRuntime.mockImplementation(
        async (options?: { throwOnError?: boolean }) => {
          if (options?.throwOnError && source === 'client')
            throw new Error('runtime unavailable');
        },
      );
      const file = await uploadArchive(20 * 1024 * 1024);
      expect(skillsState.current.installArchive).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'demo', data: file }),
        'workspace',
      );
      expect(skillsState.current.reloadConfig).toHaveBeenCalledOnce();
      expect(skillsState.current.ensureRuntime).toHaveBeenCalledTimes(2);
      expect(skillsState.current.ensureRuntime).toHaveBeenLastCalledWith({
        throwOnError: true,
      });
      expect(document.body.textContent).toContain('installed successfully');
      expect(document.body.textContent).toContain(
        'runtime activation failed: runtime unavailable',
      );
      expect(skillsState.current.install).not.toHaveBeenCalled();
      expect(skillsState.current.lookupInstallAttempt).not.toHaveBeenCalled();
      await renderPage('/another-workspace');
      expect(document.body.textContent).not.toContain(
        'runtime activation failed',
      );
      expect(document.body.textContent).not.toContain('installed successfully');
    },
  );

  // 【補足】インストール処理の途中で「所有者（owner）」= 管理対象が切り替わった場合のテスト。
  // 切り替え方: workspace = 別ワークスペースを選ぶ / client = API クライアントが作り直される /
  // return = 別ワークスペースへ行って元に戻る（元に戻っても古い処理の結果は破棄されるべき）。
  // 中断する段階（phase）: upload = アップロード中 / refresh = 設定再読込中 / activation = ランタイム反映中。
  // pending（保留中の Promise）でその段階に処理を止め、切り替え後に finish() で再開させる。
  // 期待: 古い処理の通知（成功・警告）は表示されず、止まった段階より後の処理も呼ばれない。
  // その後、新しい所有者で行ったインストールの成功通知は正しく表示される（仕組みが壊れて何も出なくならない）。
  describe.each(['workspace', 'client', 'return'] as const)(
    'when the archive owner changes via %s',
    (change) => {
      it.each(['upload', 'refresh', 'activation'])(
        'discards old notices during %s and still reports a new install',
        async (phase) => {
          workspaceState.current.capabilities.features = [
            'workspace_skill_manage',
            'skill_archive_install',
          ];
          let finish!: () => void;
          const pending = new Promise<void>((resolve) => {
            finish = resolve;
          });
          const installed = {
            skillName: 'old-owner',
            scope: 'workspace',
            attemptId: 'attempt',
            archiveSha256: 'a'.repeat(64),
            activationWarning: 'old runtime unavailable',
          };
          skillsState.current.installArchive.mockImplementationOnce(
            async () => {
              if (phase === 'upload') await pending;
              return installed;
            },
          );
          if (phase === 'refresh') {
            skillsState.current.reloadConfig.mockImplementationOnce(
              async () => pending,
            );
          }
          skillsState.current.ensureRuntime.mockImplementation(
            async (options?: { throwOnError?: boolean }) => {
              if (phase === 'activation' && options?.throwOnError)
                await pending;
            },
          );
          await uploadArchive(3);
          if (change === 'client') {
            workspaceState.current.client = {};
            await renderPage();
          } else {
            await renderPage('/workspace/secondary');
            if (change === 'return') await renderPage();
          }
          await act(async () => {
            finish();
            await pending;
          });
          expect(container.textContent).not.toContain('installed successfully');
          expect(container.textContent).not.toContain(
            'old runtime unavailable',
          );
          expect(skillsState.current.reloadConfig).toHaveBeenCalledTimes(
            phase === 'upload' ? 0 : 1,
          );
          expect(skillsState.current.ensureRuntime).toHaveBeenCalledTimes(
            phase === 'activation' ? 2 : 1,
          );

          skillsState.current.installArchive.mockResolvedValue({
            ...installed,
            skillName: 'current-owner',
            activationWarning: undefined,
          });
          await uploadArchive(
            3,
            change === 'workspace' ? '/workspace/secondary' : undefined,
          );
          expect(container.textContent).toContain(
            'Skill “current-owner” installed successfully.',
          );
          expect(container.textContent).not.toContain(
            'old runtime unavailable',
          );
        },
      );
    },
  );

  // 【補足】以降のテストで使う無効スキル。disabledReason: 'default' は「既定で無効」（設定で有効化できる）。
  const disabledSkill: DaemonWorkspaceSkillStatus = {
    kind: 'skill',
    status: 'disabled',
    name: 'review',
    description: 'Review code',
    level: 'user',
    modelInvocable: true,
    disabledReason: 'default',
  };

  // 【補足】有効化した後の設定再読込で、スキルが一覧から消えた（0 skills）場合でも、
  // 「ワークスペース設定を更新しました」の通知は一覧側に残り、閉じるボタンで消せること。
  // 詳細ペインに出していた通知が、スキル消失と一緒に消えて結果が分からなくなるのを防ぐ。
  it('keeps the setting notice in the list when the refreshed catalog omits the Skill', async () => {
    skillsState.current.skills = [disabledSkill];
    skillsState.current.reloadConfig.mockImplementation(async () => {
      skillsState.current.skills = [];
      await renderPage();
      return { skills: [] };
    });

    await renderPage();
    await openDisabledSkill('review');
    await selectSkillAction();

    expect(container.textContent).toContain('0 skills');
    expect(container.textContent).toContain('Workspace setting updated.');
    const dismiss = container.querySelector<HTMLButtonElement>(
      '[data-slot="alert"] [aria-label="close"]',
    );
    expect(dismiss).not.toBeNull();
    await act(async () => {
      dismiss!.click();
    });
    expect(container.textContent).not.toContain('Workspace setting updated.');
  });

  // 【補足】設定の書き込みが拒否されたら、エラーを表示し、成功通知や再読込は行わず、
  // 処理中（busy）状態を解除して操作メニューを再び使えるようにすること。無効のままなので実行ボタンは無効。
  it('shows a rejected write and releases the busy state without reporting success', async () => {
    skillsState.current.skills = [disabledSkill];
    skillsState.current.setEnabled.mockRejectedValueOnce(
      new Error('Settings write denied'),
    );

    await renderPage();
    await openDisabledSkill('review');
    await selectSkillAction();

    expect(container.textContent).toContain('Settings write denied');
    expect(container.textContent).not.toContain('Skill enabled.');
    expect(skillsState.current.reloadConfig).not.toHaveBeenCalled();
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="skill-actions"]',
      )?.disabled,
    ).toBe(false);
    expect(runButton()?.disabled).toBe(true);
  });

  // 【補足】上位スコープ（system / user / systemDefaults）の設定でロックされた（disabledReason: 'hard'）スキルでも、
  // ワークスペース側の宣言を「このワークスペースで無効化」する書き込みはできること。
  // 実効状態は変わらないので「設定は更新したが、実際の利用可否は変わらない」と案内する。
  // 別ワークスペース選択中なので clientId は undefined。
  it.each(['system', 'user', 'systemDefaults'] as const)(
    'can disable a workspace declaration while %s settings keep the Skill locked',
    async (lockedScope) => {
      const locked = {
        ...disabledSkill,
        disabledReason: 'hard' as const,
        lockedScope,
      };
      skillsState.current.skills = [locked];
      skillsState.current.reloadConfig.mockResolvedValue({ skills: [locked] });

      await renderPage('/workspace/secondary');
      await openDisabledSkill('review');
      await selectSkillAction('Disable in this workspace');

      expect(skillsState.current.setEnabled).toHaveBeenCalledExactlyOnceWith(
        'review',
        false,
        { clientId: undefined },
      );
      expect(container.textContent).toContain(
        'Workspace setting updated. Effective Skill availability did not change.',
      );
      expect(runButton()?.disabled).toBe(true);
    },
  );

  // 【補足】有効/無効の切り替え処理の途中で対象（スコープ）が変わった場合のテスト。
  // 切り替え方: workspace / client / unmount（画面を閉じる）。止める段階: write = 設定書き込み中、
  // refresh = 再読込中。再開後、古い結果の通知は出さず、write で止めた場合は再読込もしない。
  // 画面が残っていれば操作メニューは処理中のまま固まらず、再び使えること。
  describe.each(['workspace', 'client', 'unmount'] as const)(
    'when the toggle scope changes via %s',
    (change) => {
      it.each(['write', 'refresh'])(
        'discards a stale result during the %s',
        async (phase) => {
          let finish!: () => void;
          const pending = new Promise<void>((resolve) => {
            finish = resolve;
          });
          skillsState.current.skills = [disabledSkill];
          if (phase === 'write') {
            skillsState.current.setEnabled.mockImplementationOnce(async () => {
              await pending;
              return { changed: true };
            });
          } else {
            skillsState.current.reloadConfig.mockImplementationOnce(
              async () => {
                await pending;
                return { skills: [] };
              },
            );
          }

          await renderPage();
          await openDisabledSkill('review');
          await selectSkillAction();
          if (change === 'workspace') {
            await renderPage('/workspace/secondary');
          } else if (change === 'client') {
            workspaceState.current.client = {};
            await renderPage();
          } else {
            await act(async () => root.render(null));
          }
          await act(async () => {
            finish();
            await pending;
          });

          expect(container.textContent).not.toContain(
            'Workspace setting updated.',
          );
          expect(container.textContent).not.toContain('Skill enabled.');
          expect(skillsState.current.reloadConfig).toHaveBeenCalledTimes(
            phase === 'write' ? 0 : 1,
          );
          if (change !== 'unmount') {
            expect(
              container.querySelector<HTMLButtonElement>(
                '[data-testid="skill-actions"]',
              )?.disabled,
            ).toBe(false);
          }
        },
      );
    },
  );

  // 【補足】廃止された旧機能名 'workspace_skill_toggle' しか持たないデーモンでは、設定書き込みに対応している
  // とみなさず、「Enable」メニューを無効化（data-disabled）すること。新機能名の有無で判定する。
  it('does not treat the retired Skill toggle capability as settings support', async () => {
    workspaceState.current.capabilities.features = ['workspace_skill_toggle'];
    skillsState.current.skills = [
      {
        kind: 'skill',
        status: 'disabled',
        name: 'review',
        description: 'Review code',
        level: 'user',
        modelInvocable: true,
        disabledReason: 'default',
      },
    ];

    await renderPage();
    await openDisabledSkill('review');

    const actions = container.querySelector<HTMLElement>(
      '[data-testid="skill-actions"]',
    );
    expect(actions).not.toBeNull();
    await act(async () => {
      actions!.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });

    const enable = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.trim() === 'Enable');
    expect(enable?.hasAttribute('data-disabled')).toBe(true);
  });

  // 【補足】ユーザーが直接呼べない（userInvocable: false、モデル専用）スキルでも、有効/無効の設定変更はできること。
  // 現在のセッションのワークスペースなので clientId 'client-1' が渡る（セッションのランタイムにも反映させるため）。
  it('allows settings writes for non-user-invocable Skills', async () => {
    const disabledSkill: DaemonWorkspaceSkillStatus = {
      kind: 'skill',
      status: 'disabled',
      name: 'model-only-helper',
      description: 'Model-only helper',
      level: 'user',
      modelInvocable: true,
      userInvocable: false,
      disabledReason: 'default',
    };
    const enabledSkill: DaemonWorkspaceSkillStatus = {
      ...disabledSkill,
      status: 'ok',
      disabledReason: undefined,
    };
    skillsState.current.skills = [disabledSkill];
    skillsState.current.reloadConfig.mockResolvedValue({
      v: 1,
      workspaceCwd: '/workspace/demo',
      initialized: true,
      skills: [enabledSkill],
      errors: [],
    });

    await renderPage();
    await openDisabledSkill(disabledSkill.name);
    await selectSkillAction();

    expect(skillsState.current.setEnabled).toHaveBeenCalledWith(
      disabledSkill.name,
      true,
      { clientId: 'client-1' },
    );
  });

  // 【補足】セッションと異なるワークスペース（secondary）を選んで操作するときは clientId を渡さない
  // （別ワークスペースの設定変更で、現在のセッションのランタイムを再読込させないため）。
  // 後半: 接続が secondary に移っても、props 省略時の管理対象は useWorkspace() の '/workspace/demo' のままなので
  // 一致せず、やはり clientId は undefined になる。
  it('omits the active workspace client id for a selected workspace', async () => {
    skillsState.current.skills = [
      {
        kind: 'skill',
        status: 'disabled',
        name: 'review',
        description: 'Review code',
        level: 'user',
        modelInvocable: true,
        disabledReason: 'default',
      },
    ];

    await renderPage('/workspace/secondary');
    await openDisabledSkill('review');
    await selectSkillAction();

    expect(skillsState.current.setEnabled).toHaveBeenCalledWith(
      'review',
      true,
      { clientId: undefined },
    );
    connectionState.current.workspaceCwd = '/workspace/secondary';
    await renderPage();
    await selectSkillAction();
    expect(skillsState.current.setEnabled).toHaveBeenLastCalledWith(
      'review',
      true,
      { clientId: undefined },
    );
  });

  // 【補足】明示的に選んだワークスペースがセッションのワークスペースと一致すれば clientId を渡す。
  it('keeps the client id for an explicitly selected active workspace', async () => {
    connectionState.current.workspaceCwd = '/workspace/secondary';
    skillsState.current.skills = [
      {
        kind: 'skill',
        status: 'disabled',
        name: 'review',
        description: 'Review code',
        level: 'user',
        modelInvocable: true,
        disabledReason: 'default',
      },
    ];

    await renderPage('/workspace/secondary');
    await openDisabledSkill('review');
    await selectSkillAction();

    expect(skillsState.current.setEnabled).toHaveBeenCalledWith(
      'review',
      true,
      { clientId: 'client-1' },
    );
  });

  // 【補足】設定ファイル上の一覧（configSkills）に無く、ランタイムが発見しただけのスキル
  // （デーモン外で追加されたもの）でも、有効化の操作ができること。
  it('keeps runtime-discovered installed Skills manageable', async () => {
    skillsState.current.skills = [
      {
        kind: 'skill',
        status: 'disabled',
        name: 'external',
        description: 'Added outside the daemon',
        level: 'project',
        modelInvocable: true,
        disabledReason: 'hard',
      },
    ];
    skillsState.current.configSkills = [];

    await renderPage();
    await openDisabledSkill('external');
    await selectSkillAction();

    expect(skillsState.current.setEnabled).toHaveBeenCalledWith(
      'external',
      true,
      { clientId: 'client-1' },
    );
  });

  // 【補足】セッションが secondary にいるのに demo のスキルを表示している場合、「Reference skill」は無効で
  // 押しても onUseSkill は呼ばれない（セッションの cwd に存在しないスキルを参照させないため）。
  // secondary を管理対象に選び直すと有効になる。
  it('does not run a Skill from a workspace other than the active session', async () => {
    const onUseSkill = vi.fn();
    skillsState.current.skills = [
      {
        kind: 'skill',
        status: 'ok',
        name: 'deploy',
        description: 'Deploy from the selected workspace',
        level: 'project',
        modelInvocable: true,
      },
    ];

    connectionState.current.workspaceCwd = '/workspace/secondary';
    await renderPage(undefined, onUseSkill);
    await openSkill('deploy');

    expect(runButton()?.disabled).toBe(true);
    runButton()?.click();
    expect(onUseSkill).not.toHaveBeenCalled();
    await renderPage('/workspace/secondary', onUseSkill);
    expect(runButton()?.disabled).toBe(false);
  });

  // 【補足】セッション中（sessionId あり）なのにセッションのワークスペースが不明な場合は、
  // 主ワークスペースと同じだと決めつけない。実行ボタンは無効、設定変更（Disable）は clientId なしで行う。
  it('does not target the primary workspace from a live session', async () => {
    const onUseSkill = vi.fn();
    connectionState.current.sessionId = 'live-session';
    connectionState.current.workspaceCwd = undefined;
    skillsState.current.skills = [
      {
        kind: 'skill',
        status: 'ok',
        name: 'deploy',
        description: 'Deploy from the primary workspace',
        level: 'project',
        modelInvocable: true,
      },
    ];

    await renderPage(undefined, onUseSkill);
    await openSkill('deploy');

    expect(runButton()?.disabled).toBe(true);
    runButton()?.click();
    expect(onUseSkill).not.toHaveBeenCalled();

    const actions = container.querySelector<HTMLElement>(
      '[data-testid="skill-actions"]',
    );
    await act(async () => {
      actions!.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    const disable = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.trim() === 'Disable');
    expect(disable).toBeDefined();
    await act(async () => {
      disable!.click();
      await Promise.resolve();
    });
    expect(skillsState.current.setEnabled).toHaveBeenCalledWith(
      'deploy',
      false,
      { clientId: undefined },
    );
  });

  // 【補足】通常の有効化の後は、デーモンから再読込した正式な状態（enabled）を表示し、
  // 「Skill enabled.」の通知と、実行ボタンの有効化を確認する。
  it('shows the authoritative enabled state after a normal toggle', async () => {
    const disabledSkill: DaemonWorkspaceSkillStatus = {
      kind: 'skill',
      status: 'disabled',
      name: 'review',
      description: 'Review code',
      level: 'user',
      modelInvocable: true,
      disabledReason: 'default',
    };
    const enabledSkill: DaemonWorkspaceSkillStatus = {
      ...disabledSkill,
      status: 'ok',
      disabledReason: undefined,
    };
    skillsState.current.skills = [disabledSkill];
    skillsState.current.reloadConfig.mockResolvedValue({
      v: 1,
      workspaceCwd: '/workspace/demo',
      initialized: true,
      skills: [enabledSkill],
      errors: [],
    });

    await renderPage();
    await openDisabledSkill(disabledSkill.name);
    await selectSkillAction();
    skillsState.current.skills = [enabledSkill];
    await renderPage();

    expect(container.textContent).toContain('Skill enabled.');
    expect(container.textContent).toContain('enabled');
    expect(runButton()?.disabled).toBe(false);
  });

  // 【補足】有効化を試みても無効のままになるスキルの案内文を、ケース別に検証する（$label に label が入る）:
  // - 上位スコープでロック済み・設定変更なし（changed: false）→「既に要求どおりの設定で、何も変更していない」
  // - 拡張機能が非アクティブ（inactive_extension）・変更なし → 同上
  // - ワークスペース設定は変わったがロックで実効状態は変わらない（changed: true）→「設定は更新、利用可否は不変」
  // いずれも再読込は 1 回行い、状態は disabled のまま、実行ボタンは無効のまま。
  it.each([
    {
      label: 'higher-scope locked',
      changed: false,
      notice:
        'Skill already has the requested workspace setting; no setting was changed.',
      skill: {
        kind: 'skill' as const,
        status: 'disabled' as const,
        name: 'locked',
        description: 'Locked by user settings',
        level: 'bundled' as const,
        modelInvocable: true,
        disabledReason: 'hard' as const,
        lockedScope: 'user' as const,
      },
    },
    {
      label: 'inactive Extension',
      changed: false,
      notice:
        'Skill already has the requested workspace setting; no setting was changed.',
      skill: {
        kind: 'skill' as const,
        status: 'disabled' as const,
        name: 'inactive',
        description: 'Inactive extension skill',
        level: 'extension' as const,
        modelInvocable: true,
        extensionName: 'demo',
        disabledReason: 'inactive_extension' as const,
      },
    },
    {
      label: 'changed default-disabled and higher-scope locked',
      changed: true,
      notice:
        'Workspace setting updated. Effective Skill availability did not change.',
      skill: {
        kind: 'skill' as const,
        status: 'disabled' as const,
        name: 'default-locked',
        description: 'Default-disabled and locked by user settings',
        level: 'bundled' as const,
        modelInvocable: true,
        disabledReason: 'hard' as const,
        lockedScope: 'user' as const,
      },
    },
  ])(
    'reports the workspace result for a $label Skill that stays disabled',
    async ({ skill, changed, notice }) => {
      skillsState.current.skills = [skill];
      skillsState.current.setEnabled.mockResolvedValueOnce({ changed });
      skillsState.current.reloadConfig.mockResolvedValue({
        v: 1,
        workspaceCwd: '/workspace/demo',
        initialized: true,
        skills: [skill],
        errors: [],
      });

      await renderPage();
      await openDisabledSkill(skill.name);
      expect(runButton()?.disabled).toBe(true);

      await selectSkillAction();

      expect(skillsState.current.setEnabled).toHaveBeenCalledWith(
        skill.name,
        true,
        { clientId: 'client-1' },
      );
      expect(skillsState.current.reloadConfig).toHaveBeenCalledTimes(1);
      skillsState.current.skills = [{ ...skill }];
      await renderPage();
      expect(container.textContent).toContain(notice);
      expect(container.textContent).toContain('disabled');
      expect(runButton()?.disabled).toBe(true);
    },
  );
});
