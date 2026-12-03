/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedAgentProvider } from '../managed/managed-agent-provider';

// 【補足】このファイルの役割: PluginManagerPage.tsx（拡張機能 / MCP / スキル / エージェントの 4 タブをまとめた
// 「プラグイン管理」画面のコンテナ）のテスト。各タブの中身の子ページはモックに置き換え、
// このコンテナの責務 = タブ切り替え・ワークスペース選択・戻るボタン・「管理モード（Managed Agent）」との切り替え を検証する。
// 構成:
// 1. 先頭のトップレベル it 群: 管理モード（managedExtensions / managedSkills / managedMcp）では
//    デーモン（daemon）側の画面を使わず、選択中の Managed セッションを対象に問い合わせること
// 2. 'Skills workspace selector': スキルタブのワークスペース選択と、詳細画面での選択ロック
// 3. 'back control': 「会話に戻る」ボタンの表示条件
// 4. 'MCP workspace selection': MCP/拡張機能タブのワークスペース選択と、外部からの遷移要求への追従
// 呼び出し元は client/App.tsx。

// 【補足】React に act() を使うテスト環境であることを知らせるフラグ（Object.assign で globalThis に設定）。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface TestWorkspace {
  id: string;
  cwd: string;
  displayName?: string;
  primary: boolean;
  trusted: boolean;
}

// 【補足】useWorkspace() が返すワークスペース状態のモック。vi.hoisted で vi.mock より先に作り、
// 各 describe の beforeEach で features（デーモンの機能フラグ）や workspaces（ワークスペース一覧）を書き換えて
// 状況を切り替える。例: 'workspace_skills_config_runtime' があるとスキルをワークスペースごとに管理できる。
const { workspaceState } = vi.hoisted(() => ({
  workspaceState: {
    workspaceCwd: '/work/a',
    capabilities: {
      features: [] as string[],
      workspaces: [] as Array<{
        id: string;
        cwd: string;
        displayName?: string;
        primary: boolean;
        trusted: boolean;
      }>,
    },
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => workspaceState,
  useOptionalWorkspace: () => undefined,
}));

// 【補足】拡張機能ページのモック。managed が渡されたら本物の ManagedExtensionsManagerPage（管理モード用）を描画し、
// そうでなければデーモン用ページの代わりに data-testid="daemon-extensions-page" の目印だけを描画する。
// これで「管理モードでデーモン側ページが使われていないか」と「どのワークスペースを対象にしているか」を判定できる。
// 非同期ファクトリ内の await import() は、モック定義の中で別モジュールを読み込むための書き方。
vi.mock('../extensions/ExtensionsManagerPage', async () => {
  const { ManagedExtensionsManagerPage } = await import(
    '../managed/ManagedExtensionsManagerPage'
  );
  return {
    ExtensionsManagerPage: (props: {
      managed?: {
        provider: ManagedAgentProvider;
        workspaceId?: string;
        sessionId?: string;
      };
      workspaceCwd?: string;
      workspaceControl?: ReactNode;
      onClose: () => void;
    }) =>
      props.managed ? (
        <ManagedExtensionsManagerPage
          {...props.managed}
          onClose={props.onClose}
        />
      ) : (
        <div
          data-testid="daemon-extensions-page"
          data-workspace={props.workspaceCwd ?? ''}
        >
          Extensions
        </div>
      ),
  };
});
vi.mock('../agents/AgentsManagerPage', () => ({
  AgentsManagerPage: () => <div>Agents</div>,
}));
// 【補足】スキルページのモック。「open skill」で詳細表示に切り替わり、embedded.onDetailChange(true) で親に通知する。
// 詳細表示では対象ワークスペース（workspaceCwd）と、親から渡されたワークスペース選択 UI（workspaceControl）を表示する。
// embedded.onBack があれば詳細画面用の「back」ボタンも出す。親（PluginManagerPage）の連携動作を検証するための最小実装。
vi.mock('../skills/SkillsManagerPage', async () => {
  const React = await import('react');
  return {
    SkillsManagerPage: (props: {
      workspaceCwd?: string;
      workspaceControl?: ReactNode;
      embedded?: {
        onDetailChange(open: boolean): void;
        onBack?: () => void;
      };
    }) => {
      const [detail, setDetail] = React.useState(false);
      return detail ? (
        <div>
          {props.embedded?.onBack ? (
            <button
              type="button"
              aria-label="back"
              onClick={props.embedded.onBack}
            >
              back
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => {
              setDetail(false);
              props.embedded?.onDetailChange(false);
            }}
          >
            back to skills
          </button>
          <span data-testid="workspace-cwd">{props.workspaceCwd}</span>
          {props.workspaceControl}
        </div>
      ) : (
        <button
          type="button"
          onClick={() => {
            setDetail(true);
            props.embedded?.onDetailChange(true);
          }}
        >
          open skill
        </button>
      );
    },
  };
});
// 【補足】MCP ページのモック。対象ワークスペースを data-workspace 属性に出し、「Open detail」で詳細表示を親に通知する。
vi.mock('../mcp/McpManagerPage', () => ({
  McpManagerPage: (props: {
    workspaceCwd?: string;
    workspaceControl?: ReactNode;
    embedded?: { onDetailChange(open: boolean): void };
  }) => (
    <div data-testid="mcp-page" data-workspace={props.workspaceCwd}>
      {props.workspaceControl}
      <button
        type="button"
        onClick={() => props.embedded?.onDetailChange(true)}
      >
        Open detail
      </button>
    </div>
  ),
}));

// 【補足】テスト対象はトップレベル await の動的 import で読み込む。上の vi.mock がすべて適用された後に
// モジュールが評価されることを確実にするため。
const { PluginManagerPage } = await import('./PluginManagerPage');
const { I18nProvider } = await import('../../i18n');

// 【補足】管理モードでセッション未選択のとき、デーモン側の拡張機能ページは描画せず、
// 「ワークスペースとセッションを選択してください」という案内を出すこと（誤ってデーモン側の設定を操作させないため）。
it('keeps Managed Extensions separate from the daemon before Session selection', async () => {
  const provider = { storageKey: 'managed' } as ManagedAgentProvider;
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <PluginManagerPage
          onClose={vi.fn()}
          onUseSkill={vi.fn()}
          managedExtensions={{ provider }}
        />
      </I18nProvider>,
    ),
  );
  expect(
    container.querySelector('[data-testid="daemon-extensions-page"]'),
  ).toBeNull();
  expect(container.textContent).toContain(
    'Select a workspace and session to manage extensions.',
  );
});

// 【補足】managedSkills のときは、デーモンのスキル編集画面（モックの「open skill」）ではなく
// 「Managed Skills」画面を表示し、セッションに固定されたスキル（Static session snapshot＝編集不可）として一覧すること。
it('opens Managed Skills with immutable static-source labels instead of the daemon Skills editor', async () => {
  const provider = {
    storageKey: 'managed',
    extensions: {
      list: vi.fn(async () => ({ supported: true, extensions: [] })),
      query: vi.fn(async () => ({
        sessionId: 'session',
        supported: true,
        revision: 0,
        extensions: [],
        requestedExtensions: [],
      })),
    },
    skills: {
      list: vi.fn(async () => ({
        skills: [{ name: 'base-skill', description: 'Fixed instructions' }],
      })),
    },
  } as unknown as ManagedAgentProvider;
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <PluginManagerPage
          onClose={vi.fn()}
          onUseSkill={vi.fn()}
          initialTab="skills"
          managedSkills
          managedExtensions={{
            provider,
            workspaceId: 'workspace',
            sessionId: 'session',
          }}
        />
      </I18nProvider>,
    ),
  );
  expect(container.querySelector('h2')?.textContent).toBe('Managed Skills');
  expect(container.textContent).toContain('base-skill');
  expect(container.textContent).toContain('Static session snapshot');
  expect(
    [...container.querySelectorAll('button')].some(
      (button) => button.textContent === 'open skill',
    ),
  ).toBe(false);
});

// 【補足】スキルと MCP を含む複合拡張機能（components: ['skills', 'mcp']）由来の MCP サーバーは MCP タブ単独では編集できないため、
// 「接続設定を編集」を押すと Managed extensions タブへ遷移すること。
// pin（拡張機能の ID・リビジョン・ダイジェスト）と manifest は、管理エージェント側の拡張機能パッケージを表すテストデータ。
it('navigates composite MCP edits to the Managed Extensions tab', async () => {
  const pin = {
    extensionId: 'ext_00000000-0000-4000-8000-000000000001',
    packageRevision: 1,
    packageDigest: 'a'.repeat(64),
  };
  const manifest = {
    schemaVersion: 1,
    compilerVersion: 1,
    name: 'composite',
    version: '1',
    target: { platform: 'linux', arch: 'x64' },
    components: ['skills', 'mcp'],
  };
  const provider = {
    storageKey: 'managed',
    extensions: {
      list: vi.fn(async () => ({
        supported: true,
        extensions: [{ pin, manifest }],
        selfService: { supported: true, canPublish: true },
      })),
      query: vi.fn(async () => ({
        sessionId: 'session',
        supported: true,
        revision: 0,
        extensions: [pin],
        requestedExtensions: [pin],
        selfService: { supported: true, canApply: true },
      })),
      inspect: vi.fn(async () => ({
        manifest,
        mcpServers: [
          { name: 'first', recipe: {}, redacted: false },
          { name: 'second', recipe: {}, redacted: false },
        ],
        skills: [],
        files: [],
        fileCount: 0,
        truncated: false,
        settings: [],
      })),
      importPackage: vi.fn(),
      previewPackage: vi.fn(),
      lookupPackageOperation: vi.fn(),
      lookupApplyOperation: vi.fn(),
    },
  } as unknown as ManagedAgentProvider;
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <PluginManagerPage
          onClose={vi.fn()}
          onUseSkill={vi.fn()}
          initialTab="mcp"
          managedExtensions={{
            provider,
            workspaceId: 'workspace',
            sessionId: 'session',
          }}
          managedMcp={{
            provider,
            workspaceId: 'workspace',
            sessionId: 'session',
          }}
        />
      </I18nProvider>,
    ),
  );
  const edit = [
    ...container.querySelectorAll<HTMLButtonElement>('button'),
  ].find((button) => button.textContent === 'Edit connection configuration')!;
  await act(async () => edit.click());
  expect(container.querySelector('h2')?.textContent).toBe('Managed extensions');
});

// 【補足】管理モードの拡張機能タブは、選択中のワークスペースで list、セッションで query を 1 回ずつ呼ぶこと。
// セッションを切り替えたら新しいワークスペース/セッションで再問い合わせし（AbortSignal 付き＝古いリクエストは中断可能）、
// 表示しただけで apply（適用）を勝手に呼ばないことも確認する。
it('queries the selected Managed Extension Workspace and Session and follows selection changes', async () => {
  const list = vi.fn(async () => ({ supported: true, extensions: [] }));
  const query = vi.fn(async (sessionId: string) => ({
    sessionId,
    supported: true,
    revision: 0,
    extensions: [],
    requestedExtensions: [],
  }));
  const provider = {
    storageKey: 'managed',
    extensions: { list, query, apply: vi.fn() },
  } as unknown as ManagedAgentProvider;
  const render = async (sessionId: string) => {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PluginManagerPage
            onClose={vi.fn()}
            onUseSkill={vi.fn()}
            managedExtensions={{
              provider,
              sessionId,
              workspaceId: `workspace-${sessionId}`,
            }}
          />
        </I18nProvider>,
      );
    });
  };
  await render('session-a');
  expect(list).toHaveBeenCalledExactlyOnceWith(
    'workspace-session-a',
    expect.anything(),
  );
  expect(query).toHaveBeenCalledExactlyOnceWith('session-a', expect.anything());
  expect(
    container.querySelector('[data-testid="daemon-extensions-page"]'),
  ).toBeNull();
  await render('session-b');
  expect(list).toHaveBeenLastCalledWith(
    'workspace-session-b',
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  expect(query).toHaveBeenLastCalledWith('session-b', expect.anything());
  expect(provider.extensions!.apply).not.toHaveBeenCalled();
});

// 【補足】管理モードの MCP タブでセッション未選択のとき、デーモン側 MCP ページもワークスペース選択も出さず、
// 管理モード用 MCP 画面に「Managed セッションを選択してください」と表示すること。
it('keeps the Managed MCP entry separate from the daemon when no Session is selected', async () => {
  const provider = { storageKey: 'managed' } as ManagedAgentProvider;
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <PluginManagerPage
          onClose={vi.fn()}
          onUseSkill={vi.fn()}
          initialTab="mcp"
          managedMcp={{ provider }}
        />
      </I18nProvider>,
    ),
  );
  expect(container.querySelector('[data-testid="mcp-page"]')).toBeNull();
  expect(container.querySelector('[data-managed-mcp-manager]')).not.toBeNull();
  expect(container.textContent).toContain('Select a Managed Session');
  expect(container.querySelector('[aria-label="Workspace"]')).toBeNull();
});

// 【補足】管理モードの MCP タブは選択中セッションで query を呼び、セッション切り替え時に新しいセッションで再問い合わせして
// 表示も切り替える（古いセッション名が残らない）こと。表示しただけで submit（変更送信）は呼ばないこと。
it('queries the selected Managed Session through the MCP tab and follows Session changes', async () => {
  const query = vi.fn(async (sessionId: string) => ({
    sessionId,
    revision: 0,
    supported: true,
    availableServers: [],
    servers: [],
  }));
  const provider = {
    storageKey: 'managed',
    mcpManagement: { query, submit: vi.fn(), operation: vi.fn() },
  } as unknown as ManagedAgentProvider;
  const render = async (sessionId: string) => {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PluginManagerPage
            onClose={vi.fn()}
            onUseSkill={vi.fn()}
            initialTab="mcp"
            managedMcp={{
              provider,
              sessionId,
              workspaceId: `workspace-${sessionId}`,
            }}
          />
        </I18nProvider>,
      );
    });
  };
  await render('session-a');
  expect(query).toHaveBeenCalledExactlyOnceWith(
    'session-a',
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  expect(container.querySelector('[data-testid="mcp-page"]')).toBeNull();
  expect(
    container.querySelector('[data-managed-mcp-manager]')?.textContent,
  ).toContain('session-a');
  await render('session-b');
  expect(query).toHaveBeenLastCalledWith('session-b', expect.anything());
  expect(
    container.querySelector('[data-managed-mcp-manager]')?.textContent,
  ).toContain('session-b');
  expect(
    container.querySelector('[data-managed-mcp-manager]')?.textContent,
  ).not.toContain('session-a');
  expect(provider.mcpManagement!.submit).not.toHaveBeenCalled();
});

// 【補足】ファイル全体で共有する描画先。let 宣言は上のトップレベル it より後ろにあるが、
// it の本体はテスト実行時（宣言の評価後）に動くので問題なく参照できる。beforeEach / afterEach もファイル全体に効く。
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

describe('PluginManagerPage Skills workspace selector', () => {
  // 【補足】主ワークスペース /work/a は未信頼、/work/b は信頼済み。スキルのワークスペース別管理機能を有効にしておく。
  beforeEach(() => {
    const skillsFixture: TestWorkspace[] = [
      { id: 'a', cwd: '/work/a', primary: true, trusted: false },
      { id: 'b', cwd: '/work/b', primary: false, trusted: true },
    ];
    workspaceState.workspaceCwd = '/work/a';
    workspaceState.capabilities.features = ['workspace_skills_config_runtime'];
    workspaceState.capabilities.workspaces = skillsFixture;
  });

  // 【補足】スキル一覧ではワークスペース選択（combobox）が操作可能で、詳細画面に入ると無効化されること
  // （詳細を開いたまま対象ワークスペースが変わると、表示中のスキルと対象がずれるため）。
  // 未信頼の /work/a ではなく、最初の信頼済みワークスペース /work/b が対象になることも確認する。
  it('shows the selector on the list and disables it on Skill detail', async () => {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PluginManagerPage onClose={vi.fn()} onUseSkill={vi.fn()} />
        </I18nProvider>,
      );
    });

    const skillsTab = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Skills',
    );
    expect(skillsTab).toBeDefined();
    await act(async () => {
      skillsTab!.focus();
      skillsTab!.click();
    });

    const listSelector =
      container.querySelector<HTMLButtonElement>('[role="combobox"]');
    expect(listSelector?.disabled).toBe(false);

    const openSkill = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'open skill',
    );
    await act(async () => openSkill!.click());

    const detailSelector =
      container.querySelector<HTMLButtonElement>('[role="combobox"]');
    expect(detailSelector?.disabled).toBe(true);
    expect(
      container.querySelector('[data-testid="workspace-cwd"]')?.textContent,
    ).toBe('/work/b');
  });

  // 【補足】onSkillsWorkspaceChange で親に通知されるのは「実際に表示しているワークスペース」であること。
  // 機能フラグあり（split runtime）なら指定の /work/b、なし（旧方式）なら主ワークスペース /work/a。
  it.each([false, true])(
    'reports the displayed Skills workspace (split runtime: %s)',
    async (split) => {
      workspaceState.capabilities.features = split
        ? ['workspace_skills_config_runtime']
        : [];
      workspaceState.capabilities.workspaces[0]!.trusted = true;
      const onSkillsWorkspaceChange = vi.fn();
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <PluginManagerPage
              initialTab="skills"
              skillsWorkspaceCwd="/work/b"
              onSkillsWorkspaceChange={onSkillsWorkspaceChange}
              managedSkills
              onClose={vi.fn()}
              onUseSkill={vi.fn()}
            />
          </I18nProvider>,
        );
      });
      const expected = split ? '/work/b' : '/work/a';
      expect(onSkillsWorkspaceChange).toHaveBeenLastCalledWith(expected);
      const openSkill = [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'open skill',
      );
      await act(async () => openSkill!.click());
      expect(
        container.querySelector('[data-testid="workspace-cwd"]')?.textContent,
      ).toBe(expected);
    },
  );

  // 【補足】機能フラグが無い旧デーモンでは、ワークスペース選択を出さず主ワークスペース（/work/a）でスキルを管理すること。
  it('keeps legacy Skills management on the primary workspace', async () => {
    workspaceState.capabilities.features = [];
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PluginManagerPage onClose={vi.fn()} onUseSkill={vi.fn()} />
        </I18nProvider>,
      );
    });

    const skillsTab = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Skills',
    );
    await act(async () => {
      skillsTab!.focus();
      skillsTab!.click();
    });
    expect(container.querySelector('[role="combobox"]')).toBeNull();

    const openSkill = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'open skill',
    );
    await act(async () => openSkill!.click());
    expect(
      container.querySelector('[data-testid="workspace-cwd"]')?.textContent,
    ).toBe('/work/a');
  });
});

describe('PluginManagerPage back control', () => {
  // 【補足】「会話に戻る（Back to conversation）」ボタンを取得するヘルパー。
  const backButton = () =>
    container.querySelector<HTMLButtonElement>(
      'button[aria-label="Back to conversation"]',
    );

  // 【補足】showBackButton 指定時は戻るボタンを出し、押すと onClose が呼ばれること。
  it('renders a back control wired to onClose', async () => {
    const onClose = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PluginManagerPage
            onClose={onClose}
            onUseSkill={vi.fn()}
            showBackButton
          />
        </I18nProvider>,
      );
    });

    expect(backButton()).not.toBeNull();
    await act(async () => backButton()!.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】タブを MCP に切り替えても戻るボタンが残ること。Radix のタブは mousedown で切り替わるため mousedown も送る。
  // vi.waitFor は条件が満たされるまで繰り返し確認する（非同期描画の完了待ち）。
  it('keeps the back control after switching tabs', async () => {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PluginManagerPage
            onClose={vi.fn()}
            onUseSkill={vi.fn()}
            showBackButton
          />
        </I18nProvider>,
      );
    });

    const mcpTab = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'MCP',
    );
    await act(async () => {
      mcpTab?.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
      mcpTab?.click();
    });

    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="mcp-page"]'),
      ).not.toBeNull();
    });
    expect(backButton()).not.toBeNull();
  });

  // 【補足】showBackButton を指定しなければ戻るボタンは出さないこと。
  it('omits the back control by default', async () => {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PluginManagerPage onClose={vi.fn()} onUseSkill={vi.fn()} />
        </I18nProvider>,
      );
    });

    expect(backButton()).toBeNull();
  });

  // 【補足】詳細画面では、ヘッダーの戻るボタンの代わりに子ページ側の「back」ボタンを 1 つだけ出し、それでも onClose に繋がること
  // （戻るボタンが 2 つ並ぶ混乱を避ける）。
  it('keeps a back control in a detail view', async () => {
    const onClose = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PluginManagerPage
            onClose={onClose}
            onUseSkill={vi.fn()}
            showBackButton
            initialTab="skills"
          />
        </I18nProvider>,
      );
    });

    const openSkill = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'open skill',
    );
    await act(async () => openSkill!.click());

    expect(backButton()).toBeNull();
    const detailBack = container.querySelector<HTMLButtonElement>(
      'button[aria-label="back"]',
    );
    expect(detailBack).not.toBeNull();
    await act(async () => detailBack!.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】管理モードでも子ページ側の「back」は 1 つだけで、ヘッダーの戻るボタンも表示されること。
  it('keeps a single back control in managed mode', async () => {
    const provider = { storageKey: 'managed' } as ManagedAgentProvider;
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PluginManagerPage
            onClose={vi.fn()}
            onUseSkill={vi.fn()}
            showBackButton
            managedExtensions={{ provider }}
          />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelectorAll('button[aria-label="back"]'),
    ).toHaveLength(1);
    expect(backButton()).not.toBeNull();
  });
});

describe('PluginManagerPage MCP workspace selection', () => {
  // 【補足】信頼済みのワークスペースを 2 つ（Primary / Secondary）用意する。機能フラグは無し。
  beforeEach(() => {
    const mcpFixture: TestWorkspace[] = [
      {
        id: 'primary',
        cwd: '/work/primary',
        displayName: 'Primary',
        primary: true,
        trusted: true,
      },
      {
        id: 'secondary',
        cwd: '/work/secondary',
        displayName: 'Secondary',
        primary: false,
        trusted: true,
      },
    ];
    workspaceState.workspaceCwd = '/work/primary';
    workspaceState.capabilities.features = [];
    workspaceState.capabilities.workspaces = mcpFixture;
  });

  // 【補足】MCP タブでワークスペース選択が表示され、初期は主ワークスペース、Secondary を選ぶと MCP ページの対象が切り替わること。
  // MCP の詳細画面に入るとワークスペース選択が無効化される（ロックされる）こと。
  it('shows the multi-workspace selector and locks it in MCP detail', async () => {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PluginManagerPage onClose={vi.fn()} onUseSkill={vi.fn()} />
        </I18nProvider>,
      );
    });

    const mcpTab = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'MCP',
    );
    expect(mcpTab).toBeDefined();
    await act(async () => {
      mcpTab?.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
      mcpTab?.click();
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    await vi.waitFor(() => {
      expect(
        container.querySelector('button[aria-label="Workspace"]'),
      ).not.toBeNull();
    });
    const rootSelector = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Workspace"]',
    )!;
    expect(rootSelector.disabled).toBe(false);
    expect(
      container
        .querySelector('[data-testid="mcp-page"]')
        ?.getAttribute('data-workspace'),
    ).toBe('/work/primary');

    await act(async () => rootSelector.click());
    const secondary = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((option) => option.textContent?.trim() === 'Secondary');
    expect(secondary).toBeDefined();
    await act(async () => secondary?.click());
    expect(
      container
        .querySelector('[data-testid="mcp-page"]')
        ?.getAttribute('data-workspace'),
    ).toBe('/work/secondary');

    const openDetail = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Open detail',
    );
    await act(async () => {
      openDetail?.click();
    });

    const detailSelector = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Workspace"]',
    );
    expect(detailSelector?.disabled).toBe(true);
  });

  // 【補足】主ワークスペースが未信頼なら、最初の信頼済みワークスペース（/work/secondary）を初期選択すること。
  it('selects the first trusted workspace', async () => {
    workspaceState.capabilities.workspaces[0]!.trusted = false;
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PluginManagerPage onClose={vi.fn()} onUseSkill={vi.fn()} />
        </I18nProvider>,
      );
    });

    const mcpTab = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'MCP',
    );
    await act(async () => {
      mcpTab?.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
      mcpTab?.click();
    });

    expect(
      container
        .querySelector('[data-testid="mcp-page"]')
        ?.getAttribute('data-workspace'),
    ).toBe('/work/secondary');
  });

  // 【補足】initialWorkspaceCwd で開いたときの対象ワークスペースを指定できること。
  // さらに navigationRequest（遷移要求の連番）が変わると、新しい initialTab / initialWorkspaceCwd に追従して
  // タブとワークスペースを切り替えること（例: 別の場所から「この MCP 設定を開く」と要求された場合）。
  it('targets initialWorkspaceCwd on Extensions and follows navigationRequest updates', async () => {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PluginManagerPage
            onClose={vi.fn()}
            onUseSkill={vi.fn()}
            initialTab="extensions"
            initialWorkspaceCwd="/work/secondary"
            navigationRequest={1}
          />
        </I18nProvider>,
      );
    });

    expect(
      container
        .querySelector('[data-testid="daemon-extensions-page"]')
        ?.getAttribute('data-workspace'),
    ).toBe('/work/secondary');
    expect(
      container.querySelector('button[aria-label="Workspace"]'),
    ).not.toBeNull();

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PluginManagerPage
            onClose={vi.fn()}
            onUseSkill={vi.fn()}
            initialTab="mcp"
            initialWorkspaceCwd="/work/primary"
            navigationRequest={2}
          />
        </I18nProvider>,
      );
    });

    expect(
      container
        .querySelector('[data-testid="mcp-page"]')
        ?.getAttribute('data-workspace'),
    ).toBe('/work/primary');
  });
});
