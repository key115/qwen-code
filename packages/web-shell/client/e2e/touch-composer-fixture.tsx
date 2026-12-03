import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatEditor } from '../components/ChatEditor';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../themeContext';
import { WebShellCustomizationProvider } from '../customization';
import { ManagedWorktreePopover } from '../components/managed/ManagedWorktreePopover';
import '../styles/globals.css';
import '../styles/standalone.css';

// 【補足】このファイルの役割: タッチ端末（モバイル幅）でのコンポーザー表示を検証する E2E フィクスチャ。
// touch-composer-fixture.html から読み込まれ、web-shell.composer-host.mobile.spec.ts が
// ?scenario=... を指定して開く。デーモンには接続せず、ChatEditor 単体を固定データで描画する。
// シナリオ:
//   - managed-worktree           : マネージド worktree 用ポップオーバーを Git 欄に差し込む
//   - wide-git / interactive-git : 長いワークスペース名・ブランチ名で 1 行に収まるか（interactive は
//                                  scratch/既存フォルダ追加にも対応）
//   - long-model / long-mode     : 非常に長いモデル名・承認モード名の省略表示
//   - no-add-history / no-add-running : 追加メニュー無しでの履歴操作・実行中表示
// 未知のシナリオは例外を投げ、テストの指定ミスを早期に検出する。

// 【補足】折り返し・省略表示を確実に起こすため、極端に長いワークスペース名を作る。
const params = new URLSearchParams(location.search);
const scenario = params.get('scenario');
const primaryCwd = '/tmp/qwen-code-x1-mobile-demo';
const longWorkspaceName = 'long-workspace-name-'.repeat(15);
const longCwd = `/tmp/${longWorkspaceName}`;

// 【補足】シナリオに応じた ChatEditor を返す。選択ワークスペースや Git 作業意図は state で持ち、
// タップ操作での変更が画面に反映されるようにしている。gitModeIntent の型は
// mode を判別キーとする判別可能なユニオン型（discriminated union）。
function Fixture() {
  const [selectedWorkspaceCwd, setSelectedWorkspaceCwd] = useState(
    scenario === 'wide-git' ||
      scenario === 'interactive-git' ||
      scenario === 'managed-worktree'
      ? longCwd
      : primaryCwd,
  );
  const [gitModeIntent, setGitModeIntent] = useState<
    | { mode: 'current' }
    | { mode: 'branch'; name: string }
    | { mode: 'worktree' }
  >({ mode: 'current' });
  const [managedOpen, setManagedOpen] = useState(false);
  const [managedWorktree, setManagedWorktree] = useState(false);
  if (scenario === 'managed-worktree') {
    return (
      <ChatEditor
        onSubmit={() => undefined}
        commands={[]}
        attachmentsEnabled={false}
        visibleToolbarActions={['workspace']}
        gitContextControl={
          <ManagedWorktreePopover
            worktree={managedWorktree}
            currentBranch={`feature/${'long-branch-'.repeat(6)}`}
            open={managedOpen}
            onOpenChange={setManagedOpen}
            disabled={false}
            onWorktreeChange={setManagedWorktree}
            onManage={() => undefined}
          />
        }
        workspaces={[
          {
            id: 'primary',
            label: longWorkspaceName,
            cwd: longCwd,
            primary: true,
            trusted: true,
          },
          {
            id: 'other',
            label: 'another-project',
            cwd: '/tmp/another-project',
            primary: false,
            trusted: true,
          },
        ]}
        selectedWorkspaceCwd={selectedWorkspaceCwd}
        onSelectWorkspace={(cwd) => setSelectedWorkspaceCwd(cwd ?? longCwd)}
      />
    );
  }
  if (scenario === 'wide-git' || scenario === 'interactive-git') {
    return (
      <ChatEditor
        onSubmit={() => undefined}
        commands={[]}
        attachmentsEnabled={false}
        workspaceFeaturesEnabled
        shellModeEnabled
        currentModel="qwen-test"
        availableModels={[{ id: 'qwen-test', label: 'Qwen Test' }]}
        visibleToolbarActions={['workspace', 'gitBranch']}
        gitBranch="feature/mobile-single-row"
        gitStatus={{
          v: 2,
          workspaceCwd: longCwd,
          branch: 'feature/mobile-single-row',
          staged: 2,
          computedAt: Date.now(),
        }}
        workspaces={[
          {
            id: 'primary',
            label: longWorkspaceName,
            cwd: longCwd,
            primary: true,
            trusted: true,
          },
          {
            id: 'other',
            label: 'another-project',
            cwd: '/tmp/another-project',
            primary: false,
            trusted: true,
          },
        ]}
        scratchWorkspaceSupported={scenario === 'interactive-git'}
        existingFolderWorkspaceSupported={scenario === 'interactive-git'}
        selectedWorkspaceCwd={selectedWorkspaceCwd}
        onSelectWorkspace={(cwd) => setSelectedWorkspaceCwd(cwd ?? longCwd)}
        gitModeIntent={gitModeIntent}
        onGitModeIntentChange={setGitModeIntent}
      />
    );
  }
  if (scenario === 'long-model' || scenario === 'long-mode') {
    const longMode =
      'An unnecessarily long approval mode label for narrow screen verification';
    return (
      <ChatEditor
        onSubmit={() => undefined}
        commands={[]}
        attachmentsEnabled={false}
        workspaceFeaturesEnabled
        shellModeEnabled
        currentMode={scenario === 'long-mode' ? longMode : 'default'}
        availableModes={
          scenario === 'long-mode' ? [longMode, 'default'] : ['default']
        }
        currentModel={
          scenario === 'long-model' ? 'deliberately-long-model' : 'short'
        }
        availableModels={
          scenario === 'long-model'
            ? [
                {
                  id: 'deliberately-long-model',
                  label:
                    'An unnecessarily long model label for narrow screen verification',
                },
              ]
            : [{ id: 'short', label: 'Short' }]
        }
        visibleToolbarActions={
          scenario === 'long-mode' ? ['approvalMode'] : ['model']
        }
      />
    );
  }
  if (scenario === 'no-add-history' || scenario === 'no-add-running') {
    return (
      <ChatEditor
        onSubmit={() => undefined}
        commands={[]}
        attachmentsEnabled={false}
        workspaceFeaturesEnabled
        shellModeEnabled
        onCancel={() => undefined}
        composerScopeKey={`probe-${scenario}`}
        currentModel="qwen-test"
        availableModels={[{ id: 'qwen-test', label: 'Qwen Test' }]}
        visibleToolbarActions={['contextUsage']}
        contextUsageAlwaysVisible
        contextWindow={100}
        tokenCount={60}
        isRunning={scenario === 'no-add-running'}
      />
    );
  }
  throw new Error(`Unknown touch composer fixture: ${scenario}`);
}

// 【補足】Web Shell 本体と同様の Provider（i18n・テーマ・カスタマイズ）で包んで描画する。
// data-web-shell-root / data-web-shell-shadcn はスコープ付き CSS を適用させるための属性。
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <I18nProvider language="en">
      <ThemeProvider value="dark">
        <main
          data-web-shell-root
          data-web-shell-shadcn
          className="dark"
          style={{ minHeight: '100vh', padding: 24 }}
        >
          <WebShellCustomizationProvider value={{ composerGlowEnabled: false }}>
            <Fixture />
          </WebShellCustomizationProvider>
        </main>
      </ThemeProvider>
    </I18nProvider>
  </StrictMode>,
);
