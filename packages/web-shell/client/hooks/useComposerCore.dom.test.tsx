// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { act, useLayoutEffect, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import {
  type ComposerSubmitCommit,
  addInlineTagEffect,
  clearComposerDraftIfMatches,
  captureComposerDraftGuard,
  getInlineComposerTags,
  useComposerCore,
  type UseComposerCoreOptions,
  type UseComposerCoreReturn,
} from './useComposerCore';
import { getPromptHistoryStorageKey } from './useInputHistory';
import { createFakeIndexedDB } from '../test/fake-indexeddb';
import type {
  UserMessageContentParser,
  WebShellComposerInput,
} from '../customization';

// 【補足】このファイルの役割: Web Shell の入力欄（コンポーザー）の中核フック useComposerCore
// （packages/web-shell/client/hooks/useComposerCore.ts）を、jsdom 上で実際に React に描画して
// 挙動を検証する DOM テスト。入力欄の本体は CodeMirror 6（EditorView）で、このフックが
// 下書き（draft）の保存・復元、プロンプト履歴（↑/↓・Ctrl-R 検索）、スラッシュコマンドメニュー、
// 貼り付け・ドラッグ＆ドロップによる画像/ファイル添付、タグ（@ファイル参照など）、送信ゲートを担う。
// 本番での主な利用元: components/ChatEditor.tsx / components/ChatPane.tsx /
// components/managed/use-managed-chat-controller.ts。
// テスト全体の構造:
// 1. Harness コンポーネントが useComposerCore を呼び、戻り値を変数 latest に退避する。
// 2. mount() が Harness を描画し、セッション切替・再描画などの操作関数を返す。
// 3. 各テストは latest 経由でフックの API を叩き、localStorage・DOM・onSubmit モックで結果を確認する。
// ファイル 1 行目の「@vitest-environment jsdom」はブラウザ相当の DOM を使う指定（Java の
// テストランナー設定アノテーションに相当）。この指定行の直後にはコメントを挟めないため、説明は import の後に置いている。
//
// 【補足】React 18+ の act() を「テスト環境」として正しく動かすためのグローバルフラグ。
// これが無いと act() の外での state 更新警告が出る／更新が反映されないことがある。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】テスト間で共有する可変状態。afterEach でリセットされる。
// - container / root: React を描画する DOM 要素と React ルート
// - latest: 直近の描画で useComposerCore が返した値（フックの公開 API）。テストはこれを操作する。
let container: HTMLDivElement | null = null;
let root: Root | null = null;
let latest: UseComposerCoreReturn | null = null;

// 【補足】テスト用ラッパーコンポーネント（ハーネス）。フックは関数コンポーネント内でしか
// 呼べないため、受け取った props をそのまま useComposerCore のオプションに渡し、
// 戻り値を latest に保存する。描画する DOM は本番と同じ前提を再現している:
// - data-web-shell-composer-surface: 「入力面」の目印。ドラッグ/貼り付けの対象判定に使われる。
// - containerRef の div: CodeMirror エディタがマウントされる場所。
// - composer-surface-input: 入力面上の「別のコントロール」。そこへの貼り付けを横取りしないかの検証用。
function Harness({
  composerInput,
  onSubmit,
  prepareSubmit,
  submitDisabled,
  renderComposerTag,
  renderComposerTagTooltip,
  onFileTagClick,
  parseUserMessageContent,
  followupState,
  onAcceptFollowup,
  sessionId,
  atWorkspaceCwd,
  composerScopeKey,
  disableLegacyHistoryFallback,
  shellModeEnabled,
  commands,
  allowEmptySlashMenu,
  cycleModeOnTab,
  onCycleMode,
  onFocusFooter,
  onImageIngestionNotice,
  workspaceUploadBusy,
  fileDragEnabled,
  attachmentsEnabled,
  persistFileReferences,
  disabled,
}: {
  composerInput?: WebShellComposerInput;
  onSubmit: ReturnType<typeof vi.fn>;
  prepareSubmit?: UseComposerCoreOptions['prepareSubmit'];
  submitDisabled?: UseComposerCoreOptions['submitDisabled'];
  renderComposerTag?: () => ReactNode;
  renderComposerTagTooltip?: () => ReactNode;
  onFileTagClick?: UseComposerCoreOptions['onFileTagClick'];
  parseUserMessageContent?: UserMessageContentParser;
  followupState?: {
    isVisible: boolean;
    shownAt: number;
    suggestion: string | null;
  };
  onAcceptFollowup?: UseComposerCoreOptions['onAcceptFollowup'];
  sessionId?: string;
  atWorkspaceCwd?: string;
  composerScopeKey?: string;
  disableLegacyHistoryFallback?: boolean;
  shellModeEnabled?: boolean;
  commands?: UseComposerCoreOptions['commands'];
  allowEmptySlashMenu?: boolean;
  cycleModeOnTab?: boolean;
  onCycleMode?: UseComposerCoreOptions['onCycleMode'];
  onFocusFooter?: UseComposerCoreOptions['onFocusFooter'];
  onImageIngestionNotice?: UseComposerCoreOptions['onImageIngestionNotice'];
  workspaceUploadBusy?: boolean;
  fileDragEnabled?: UseComposerCoreOptions['fileDragEnabled'];
  attachmentsEnabled?: UseComposerCoreOptions['attachmentsEnabled'];
  persistFileReferences?: boolean;
  disabled?: UseComposerCoreOptions['disabled'];
}) {
  // 【補足】editorTheme は空、commands 未指定は空配列、composerInputVersion は
  // composerInput があるときだけ 1（ホストからの入力注入を 1 回だけ適用させる）にしている。
  const composer = useComposerCore({
    onSubmit,
    prepareSubmit,
    submitDisabled,
    commands: commands ?? [],
    allowEmptySlashMenu,
    cycleModeOnTab,
    onCycleMode,
    onFocusFooter,
    editorTheme: {},
    renderComposerTag,
    renderComposerTagTooltip,
    onFileTagClick,
    parseUserMessageContent,
    followupState,
    onAcceptFollowup,
    sessionId,
    atWorkspaceCwd,
    composerScopeKey,
    disableLegacyHistoryFallback,
    shellModeEnabled,
    composerInput,
    composerInputVersion: composerInput ? 1 : undefined,
    onImageIngestionNotice,
    workspaceUploadBusy,
    fileDragEnabled,
    attachmentsEnabled,
    persistFileReferences,
    disabled,
  });
  latest = composer;

  return (
    <div data-web-shell-composer-surface {...composer.imageTransferHandlers}>
      <div ref={composer.containerRef} />
      <input data-testid="composer-surface-input" />
    </div>
  );
}

// 【補足】ハーネスを描画するヘルパー。引数は Harness の props とほぼ同じで、すべて省略可能
// （onSubmit は省略時 vi.fn() のモック）。戻り値の関数で「セッション切替」「コマンド一覧変更」
// 「添付可否の切替」などを再描画として表現する。
// 変化させたい値だけを current* 変数（クロージャ）に保持し、render() を再実行して props を差し替える。
async function mount({
  composerInput,
  onSubmit = vi.fn(),
  prepareSubmit,
  submitDisabled,
  renderComposerTag,
  renderComposerTagTooltip,
  onFileTagClick,
  parseUserMessageContent,
  followupState,
  onAcceptFollowup,
  sessionId,
  atWorkspaceCwd,
  composerScopeKey,
  disableLegacyHistoryFallback,
  shellModeEnabled,
  commands,
  allowEmptySlashMenu,
  cycleModeOnTab,
  onCycleMode,
  onFocusFooter,
  onImageIngestionNotice,
  workspaceUploadBusy,
  fileDragEnabled,
  attachmentsEnabled,
  persistFileReferences,
  disabled,
}: {
  composerInput?: WebShellComposerInput;
  onSubmit?: ReturnType<typeof vi.fn>;
  prepareSubmit?: UseComposerCoreOptions['prepareSubmit'];
  submitDisabled?: UseComposerCoreOptions['submitDisabled'];
  renderComposerTag?: () => ReactNode;
  renderComposerTagTooltip?: () => ReactNode;
  onFileTagClick?: UseComposerCoreOptions['onFileTagClick'];
  parseUserMessageContent?: UserMessageContentParser;
  followupState?: {
    isVisible: boolean;
    shownAt: number;
    suggestion: string | null;
  };
  onAcceptFollowup?: UseComposerCoreOptions['onAcceptFollowup'];
  sessionId?: string;
  atWorkspaceCwd?: string;
  composerScopeKey?: string;
  disableLegacyHistoryFallback?: boolean;
  shellModeEnabled?: boolean;
  commands?: UseComposerCoreOptions['commands'];
  allowEmptySlashMenu?: boolean;
  cycleModeOnTab?: boolean;
  onCycleMode?: UseComposerCoreOptions['onCycleMode'];
  onFocusFooter?: UseComposerCoreOptions['onFocusFooter'];
  onImageIngestionNotice?: UseComposerCoreOptions['onImageIngestionNotice'];
  workspaceUploadBusy?: boolean;
  fileDragEnabled?: UseComposerCoreOptions['fileDragEnabled'];
  attachmentsEnabled?: UseComposerCoreOptions['attachmentsEnabled'];
  persistFileReferences?: boolean;
  disabled?: UseComposerCoreOptions['disabled'];
} = {}) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);

  let currentPortalRoot: HTMLElement | null = null;
  let currentSessionId = sessionId;
  let currentCommands = commands;
  let currentAllowEmptySlashMenu = allowEmptySlashMenu;
  let currentWorkspaceCwd = atWorkspaceCwd;
  let currentComposerScopeKey = composerScopeKey;
  let currentAttachmentsEnabled = attachmentsEnabled;
  // 【補足】WebShellPortalRootContext はツールチップ等のポータル先（Shadow DOM 内のことがある）、
  // I18nProvider は翻訳文言（aria-label "Remove ..." など）を英語に固定するため。
  const render = () => {
    root!.render(
      <WebShellPortalRootContext.Provider value={currentPortalRoot}>
        <I18nProvider language="en">
          <Harness
            composerInput={composerInput}
            onSubmit={onSubmit}
            prepareSubmit={prepareSubmit}
            submitDisabled={submitDisabled}
            renderComposerTag={renderComposerTag}
            renderComposerTagTooltip={renderComposerTagTooltip}
            onFileTagClick={onFileTagClick}
            parseUserMessageContent={parseUserMessageContent}
            followupState={followupState}
            onAcceptFollowup={onAcceptFollowup}
            sessionId={currentSessionId}
            atWorkspaceCwd={currentWorkspaceCwd}
            composerScopeKey={currentComposerScopeKey}
            disableLegacyHistoryFallback={disableLegacyHistoryFallback}
            shellModeEnabled={shellModeEnabled}
            commands={currentCommands}
            allowEmptySlashMenu={currentAllowEmptySlashMenu}
            cycleModeOnTab={cycleModeOnTab}
            onCycleMode={onCycleMode}
            onFocusFooter={onFocusFooter}
            onImageIngestionNotice={onImageIngestionNotice}
            workspaceUploadBusy={workspaceUploadBusy}
            fileDragEnabled={fileDragEnabled}
            attachmentsEnabled={currentAttachmentsEnabled}
            persistFileReferences={persistFileReferences}
            disabled={disabled}
          />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    );
  };

  // 【補足】初回描画は async act() で包み、エフェクトやマイクロタスクまで流し切ってから返す。
  await act(async () => {
    render();
  });
  // 【補足】切替系ヘルパーは同期 act() で再描画する。セッション切替時の下書き退避・復元が
  // act() 内で同期的に終わることも、多くのテストの前提になっている。
  return {
    onSubmit,
    setCommands(next: UseComposerCoreOptions['commands']) {
      currentCommands = next;
      act(() => render());
    },
    setAllowEmptySlashMenu(next: boolean) {
      currentAllowEmptySlashMenu = next;
      act(() => render());
    },
    setPortalRoot(portalRoot: HTMLElement | null) {
      currentPortalRoot = portalRoot;
      act(() => render());
    },
    switchSession(
      nextSessionId: string | undefined,
      nextWorkspaceCwd: string | undefined,
      nextAttachmentsEnabled = currentAttachmentsEnabled,
      nextComposerScopeKey = currentComposerScopeKey,
    ) {
      currentSessionId = nextSessionId;
      currentWorkspaceCwd = nextWorkspaceCwd;
      currentAttachmentsEnabled = nextAttachmentsEnabled;
      currentComposerScopeKey = nextComposerScopeKey;
      act(() => render());
    },
    rerender() {
      act(() => render());
    },
    setAttachmentsEnabled(enabled: boolean) {
      currentAttachmentsEnabled = enabled;
      act(() => render());
    },
  };
}

// 【補足】画像取り込み（非同期の FileReader 読み込み等）が終わるまで待つヘルパー。
// setTimeout(0) で 1 tick 進めることを、未処理の画像バッチ数（pendingImageBatchCount）が 0 になるまで
// vi.waitFor で繰り返す。
async function waitForImageIngestion() {
  await vi.waitFor(async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(latest!.pendingImageBatchCount).toBe(0);
  });
}

// 【補足】下書き添付（IndexedDB への保存/読み出し）の非同期処理を 1 tick 進めるヘルパー。
async function flushDraftAttachments() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

// 【補足】session-a の下書き保存キー（localStorage）。後半の添付関連テストで共有する。
const SESSION_A_DRAFT_KEY = getSessionDraftKey('session-a');

// 【補足】各テスト後の後片付け:
// 1. React ルートをアンマウント（フックのクリーンアップで下書きフラッシュ等が走る）
// 2. 偽タイマーを本物に戻し、DOM を取り除く
// 3. このフックが使う localStorage キー（履歴・下書き）だけを削除し、テスト間の汚染を防ぐ
// 4. Shadow DOM 等へ移したツールチップ用 style を削除し、vi.stubGlobal を元に戻す
afterEach(() => {
  act(() => root?.unmount());
  vi.useRealTimers();
  container?.remove();
  for (let index = localStorage.length - 1; index >= 0; index--) {
    const key = localStorage.key(index);
    if (
      key?.startsWith('qwen-web-shell-command-history') ||
      key?.startsWith('qwen-web-shell-history') ||
      key?.startsWith('qwen-web-shell-session-draft:') ||
      key?.startsWith('qwen-web-shell-pending-task-draft:')
    ) {
      localStorage.removeItem(key);
    }
  }
  document.getElementById('web-shell-tooltip-styles')?.remove();
  root = null;
  container = null;
  latest = null;
  vi.unstubAllGlobals();
});

// 【補足】CodeMirror の編集領域（.cm-content）に ↑/↓ の keydown を送り、履歴移動を模擬する。
function pressHistoryKey(key: 'ArrowUp' | 'ArrowDown') {
  const editor = container!.querySelector('.cm-content')!;
  editor.dispatchEvent(
    new KeyboardEvent('keydown', {
      key,
      code: key,
      bubbles: true,
    }),
  );
}

// 【補足】エディタからフォーカスが外れたことを模擬する。blur 時に下書きが localStorage へ即保存される。
function blurEditor() {
  container!.querySelector('.cm-editor')!.dispatchEvent(new FocusEvent('blur'));
}

// 【補足】本番実装と同じ形式の localStorage キーを組み立てるヘルパー。
// - セッション下書き: qwen-web-shell-session-draft:<セッションID>
// - 新規タスク（セッション未割当）下書き: qwen-web-shell-pending-task-draft:<ワークスペースのパス>
function getSessionDraftKey(sessionId: string): string {
  return `qwen-web-shell-session-draft:${encodeURIComponent(sessionId)}`;
}

function getPendingTaskDraftKey(workspaceCwd: string): string {
  return `qwen-web-shell-pending-task-draft:${encodeURIComponent(workspaceCwd)}`;
}

// 【補足】CodeMirror のツールチップ（補完候補などのポップアップ）用ポータルの移動先を検証する。
// Web Shell は Shadow DOM 内にマウントされることがあり、その場合ツールチップとそのスタイルも
// 同じ Shadow Root に入れないと CSS が当たらない。
describe('useComposerCore tooltip portal', () => {
  it('moves the CodeMirror tooltip portal and styles into the shared shadow root', async () => {
    // 最初は document.body 直下にあり、ポータルルートを Shadow Root 内の要素に変えると、
    // ポータル要素とスタイル（web-shell-tooltip-styles）がそちらへ移ることを確認する。
    const { setPortalRoot } = await mount();
    const tooltipPortal = document.querySelector(
      '[data-web-shell-tooltip-portal]',
    );
    expect(tooltipPortal?.parentElement).toBe(document.body);

    const host = document.createElement('div');
    document.body.append(host);
    const shadowRoot = host.attachShadow({ mode: 'open' });
    const portalRoot = document.createElement('div');
    shadowRoot.append(portalRoot);

    setPortalRoot(portalRoot);

    expect(tooltipPortal?.parentElement).toBe(portalRoot);
    expect(
      shadowRoot.getElementById('web-shell-tooltip-styles'),
    ).not.toBeNull();
    host.remove();
  });
});

// 【補足】ホスト独自のインラインタグ（custom-reference）を下書きに保存・復元するテスト群。
// ここでのタグは本文中では "<ref:orders>" という文字列で表現され（serialized）、エディタ上では
// "Orders" というチップ（装飾）として表示される。parseUserMessageContent は本文を
// テキストとタグに分割するホスト提供のパーサー（モック）。
describe('custom inline draft tags', () => {
  const tag = {
    id: 'orders',
    value: 'Orders',
    kind: 'custom-reference',
    serialized: '<ref:orders>',
  };
  const parseUserMessageContent: UserMessageContentParser = (content) =>
    content
      .split(/(<ref:orders>)/)
      .map((text) =>
        text === tag.serialized ? { type: 'tag', tag } : { type: 'text', text },
      );

  // 【補足】文字列として打たれた "<ref:orders>"（リテラル）と、addTags で挿入したタグを区別できるか。
  // 保存→再マウント後、チップになるのは挿入した方だけで、リテラルは文字のまま残る。
  // チップを削除した後の「リテラルだけの下書き」も、再マウントでタグ化されないことを確認する。
  // metadata に BigInt（JSON 化できない値）を入れて、保存処理が例外で失敗しないことも兼ねて見ている【推測】。
  it('restores only the inserted occurrence after saving, and preserves a literal-only draft', async () => {
    const options = { sessionId: 'custom-inline', parseUserMessageContent };
    await mount(options);
    act(() => {
      latest!.setText(`literal ${tag.serialized} and `);
      latest!.addTags([{ ...tag, metadata: { unavailable: BigInt(1) } }], {
        placement: 'inline',
      });
      latest!.insertText(' afterward');
      window.dispatchEvent(new Event('pagehide'));
    });
    const original = latest!.getText();
    const storageKey = getSessionDraftKey(options.sessionId);
    expect(localStorage.getItem(storageKey)).toContain(original);

    act(() => root!.unmount());
    container!.remove();
    await mount(options);
    expect(latest!.getText()).toBe(original);
    const editor = container!.querySelector('.cm-content')!;
    expect(editor.textContent).toContain(
      `literal ${tag.serialized} and Orders`,
    );
    const remove = editor.querySelector<HTMLButtonElement>(
      '[aria-label="Remove Orders"]',
    )!;
    act(() => {
      remove.click();
      window.dispatchEvent(new Event('pagehide'));
    });
    const remaining = latest!.getText();
    expect(remaining.split(tag.serialized)).toHaveLength(2);
    act(() => root!.unmount());
    container!.remove();
    await mount(options);
    expect(latest!.getText()).toBe(remaining);
    expect(getInlineComposerTags(latest!.viewRef.current!)).toEqual([]);
  });

  // 【補足】旧形式の下書き（プレーン文字列）と、ファイルタグ付きの新形式下書き
  // （"\0qwen-file-draft:1:" + JSON）を復元するテスト。旧形式はパーサーでタグを再構築し、
  // 新形式では保存済みのファイルタグの範囲をカスタムタグで上書きしないことを確認する。
  it('hydrates legacy drafts on mount and session switch without covering a saved file tag', async () => {
    const before = `look at ${tag.serialized}`;
    const after = `${tag.serialized} and ${tag.serialized}`;
    localStorage.setItem(getSessionDraftKey('custom-legacy'), before);
    localStorage.setItem(
      getSessionDraftKey('mixed-legacy'),
      '\0qwen-file-draft:1:' +
        JSON.stringify({
          text: after,
          inlineTags: [
            {
              start: 0,
              end: tag.serialized.length,
              tag: { ...tag, kind: 'file' },
            },
          ],
          tags: [],
        }),
    );
    const mounted = await mount({
      sessionId: 'custom-legacy',
      parseUserMessageContent,
      persistFileReferences: true,
    });
    expect(latest!.getText()).toBe(before);
    expect(getInlineComposerTags(latest!.viewRef.current!)).toEqual([tag]);
    mounted.switchSession('mixed-legacy', undefined);
    expect(latest!.getText()).toBe(after);
    expect(
      getInlineComposerTags(latest!.viewRef.current!).map((item) => item.kind),
    ).toEqual(['file', tag.kind]);
  });

  // 【補足】パーサーが元の文字列と一致しない結果を返した（情報が失われる）場合は、タグ化せず
  // プレーンテキストのまま編集可能に残す、という安全側のフォールバックを検証する。
  it('keeps a legacy draft editable when the parser changes the source', async () => {
    const sessionId = 'custom-lossy-parser';
    const text = `keep this ${tag.serialized}`;
    localStorage.setItem(getSessionDraftKey(sessionId), text);
    await mount({
      sessionId,
      parseUserMessageContent: () => [{ type: 'tag', tag }],
    });
    expect(latest!.getText()).toBe(text);
    expect(getInlineComposerTags(latest!.viewRef.current!)).toEqual([]);
  });

  // 【補足】巨大な下書き（約 12,000 行）を復元するとき、カスタムタグのパース・装飾は
  // 最初のフレームの後（requestAnimationFrame で 2 フレーム後）に遅延させ、初回描画を重くしない。
  // ファイルタグは即時に、カスタムタグは遅延後に 1 回だけ装飾され、カーソル位置も末尾のまま保たれることを確認する。
  // addInlineTagEffect（CodeMirror の StateEffect）が何回発行されたかを view.update のスパイで数えている。
  it('restores large drafts after the first frame and decorates each reference once', async () => {
    vi.useFakeTimers({
      toFake: ['requestAnimationFrame', 'cancelAnimationFrame'],
    });
    const parser = vi.fn(parseUserMessageContent);
    const text = `${tag.serialized} ${tag.serialized}\n${'draft\n'.repeat(12_000)}`;
    localStorage.setItem(
      getSessionDraftKey('large'),
      '\0qwen-file-draft:1:' +
        JSON.stringify({
          text,
          tags: [],
          inlineTags: [
            {
              start: 0,
              end: tag.serialized.length,
              tag: { ...tag, kind: 'file' },
            },
          ],
          customInlineRanges: [
            {
              start: tag.serialized.length + 1,
              end: tag.serialized.length * 2 + 1,
            },
          ],
        }),
    );
    const mounted = await mount({
      sessionId: 'small',
      parseUserMessageContent: parser,
      persistFileReferences: true,
    });
    const view = latest!.viewRef.current!;
    const update = vi.spyOn(view, 'update');
    const addedKinds = () =>
      update.mock.calls.flatMap(([transactions]) =>
        transactions.flatMap((transaction) =>
          transaction.effects.flatMap((effect) =>
            effect.is(addInlineTagEffect) ? [effect.value.tag.kind] : [],
          ),
        ),
      );

    mounted.switchSession('large', undefined);
    expect(latest!.getText()).toBe(text);
    expect(view.state.selection.main.anchor).toBe(text.length);
    expect(addedKinds()).toEqual(['file']);
    act(() => {
      vi.advanceTimersToNextFrame();
    });
    expect(parser).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersToNextFrame();
    });
    expect(parser).toHaveBeenCalledExactlyOnceWith(text);
    expect(addedKinds()).toEqual(['file', tag.kind]);
    expect(view.state.selection.main.anchor).toBe(text.length);
    expect(latest!.getText()).toBe(text);
    update.mockRestore();
  });

  // 【補足】遅延装飾が終わる前（パース待ち）にユーザーが先頭へ文字を挿入し、その直後に
  // セッション切替／アンマウントした場合でも、保留中のチップ範囲が編集に合わせてずれて
  // 保存され、戻ってきたときに正しい位置でチップ化されることを確認する。
  it.each(['switch', 'unmount'])(
    'preserves a pending chip range when editing immediately before %s',
    async (action) => {
      vi.useFakeTimers({
        toFake: ['requestAnimationFrame', 'cancelAnimationFrame'],
      });
      const parser = vi.fn(parseUserMessageContent);
      const sessionId = 'pending';
      const text = `${tag.serialized} \n${'draft\n'.repeat(12_000)}`;
      localStorage.setItem(
        getSessionDraftKey(sessionId),
        '\0qwen-file-draft:1:' +
          JSON.stringify({
            text,
            tags: [],
            inlineTags: [],
            customInlineRanges: [{ start: 0, end: tag.serialized.length }],
          }),
      );
      const mounted = await mount({
        sessionId,
        parseUserMessageContent: parser,
      });
      act(() => {
        latest!.viewRef.current!.dispatch({
          changes: { from: 0, insert: `literal ${tag.serialized} and ` },
          userEvent: 'input.type',
        });
      });
      const edited = latest!.getText();
      if (action === 'switch') {
        mounted.switchSession('other', undefined);
        expect(getInlineComposerTags(latest!.viewRef.current!)).toEqual([]);
      } else {
        act(() => root!.unmount());
        container!.remove();
      }
      act(() => {
        vi.advanceTimersToNextFrame();
        vi.advanceTimersToNextFrame();
      });
      expect(parser).not.toHaveBeenCalled();

      if (action === 'switch') {
        mounted.switchSession(sessionId, undefined);
      } else {
        await mount({ sessionId, parseUserMessageContent: parser });
      }
      expect(latest!.getText()).toBe(edited);
      act(() => {
        vi.advanceTimersToNextFrame();
        vi.advanceTimersToNextFrame();
      });
      expect(parser).toHaveBeenCalledExactlyOnceWith(edited);
      expect(getInlineComposerTags(latest!.viewRef.current!)).toEqual([tag]);
      expect(container!.querySelector('.cm-content')!.textContent).toContain(
        `literal ${tag.serialized} and Orders`,
      );
    },
  );
});

// 【補足】プロンプト履歴（↑/↓・履歴検索）とセッション/ワークスペース単位の下書き保存のテスト群。
describe('useComposerCore history and drafts', () => {
  // 【補足】履歴パネル（panel）または履歴検索（search, Tab で確定）で長い 1 行エントリを呼び出した後、
  // 折り返された行の途中にカーソルがある状態で ↑/↓ を押しても、履歴移動やフッターへのフォーカス移動
  // をせず、エディタ内のカーソル移動として扱うことを検証する。paged は事前に ↑ で履歴をめくった状態か。
  // coordsAtPos をモックして「折り返しで 3 行に見える」レイアウトを jsdom 上で再現している
  // （jsdom はレイアウト計算をしないため）。
  it.each([
    ['panel', 'ArrowUp', false],
    ['panel', 'ArrowDown', false],
    ['search', 'ArrowUp', false],
    ['search', 'ArrowDown', false],
    ['panel', 'ArrowUp', true],
    ['panel', 'ArrowDown', true],
    ['search', 'ArrowUp', true],
    ['search', 'ArrowDown', true],
  ] as const)(
    'keeps caret control after a wrapped %s recall followed by %s (paged: %s)',
    async (recall, key, paged) => {
      const entry = 'line one line two line three';
      localStorage.setItem(
        getPromptHistoryStorageKey(),
        JSON.stringify([entry, 'middle prompt', 'newest prompt']),
      );
      const onFocusFooter = vi.fn(() => true);
      await mount({ onFocusFooter });
      act(() => latest!.setText('unsent draft'));
      if (paged) {
        act(() => pressHistoryKey('ArrowUp'));
        expect(latest!.getText()).toBe('newest prompt');
      }
      act(() => latest!.searchState.openHistorySearch());
      if (recall === 'panel') {
        act(() => latest!.searchState.restoreSearchMatch!(entry));
        act(() => latest!.searchState.closeSearch(false));
      } else {
        act(() =>
          latest!.searchState.handleSearchInput({
            target: { value: 'line two' },
            nativeEvent: { isComposing: false },
          } as unknown as React.ChangeEvent<HTMLInputElement>),
        );
        act(() =>
          latest!.searchState.handleSearchKeyDown({
            key: 'Tab',
            nativeEvent: { isComposing: false },
            preventDefault: vi.fn(),
          } as unknown as React.KeyboardEvent<HTMLInputElement>),
        );
      }
      expect(latest!.getText()).toBe(entry);
      const view = latest!.viewRef.current!;
      vi.spyOn(view, 'coordsAtPos').mockImplementation((position) => {
        const top =
          position === 0 ? 0 : position === view.state.doc.length ? 44 : 22;
        return { left: 0, right: 1, top, bottom: top + 22 };
      });
      act(() => view.dispatch({ selection: { anchor: 12 } }));
      act(() => pressHistoryKey(key));
      expect(latest!.getText()).toBe(entry);
      expect(onFocusFooter).not.toHaveBeenCalled();
    },
  );

  // 【補足】短いエントリをパネルから呼び出した直後の ↓ は、すぐにフッターへフォーカスを渡さず
  // エントリを保持する。↑ でめくって ↓ で戻り、さらに ↓ で初めてフッターへ移ることを確認する。
  it.each([false, true])(
    'keeps ArrowDown in a short panel recall until paging returns to its draft (paged: %s)',
    async (paged) => {
      const entry = 'short entry';
      localStorage.setItem(
        getPromptHistoryStorageKey(),
        JSON.stringify([entry, 'newest prompt']),
      );
      const onFocusFooter = vi.fn(() => true);
      await mount({ onFocusFooter });
      act(() => latest!.setText('unsent draft'));
      if (paged) {
        act(() => pressHistoryKey('ArrowUp'));
        expect(latest!.getText()).toBe('newest prompt');
      }
      act(() => latest!.searchState.restoreSearchMatch!(entry));
      act(() => pressHistoryKey('ArrowDown'));
      expect(latest!.getText()).toBe(entry);
      expect(onFocusFooter).not.toHaveBeenCalled();

      act(() => pressHistoryKey('ArrowUp'));
      expect(latest!.getText()).toBe('newest prompt');
      act(() => pressHistoryKey('ArrowDown'));
      expect(latest!.getText()).toBe(entry);
      act(() => pressHistoryKey('ArrowDown'));
      expect(onFocusFooter).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】テキストを範囲選択中の ↑/↓ は履歴移動ではなく選択解除・カーソル移動として扱われる。
  it.each(['ArrowUp', 'ArrowDown'] as const)(
    'keeps a selected history entry when pressing %s',
    async (key) => {
      const entry = 'recalled entry';
      localStorage.setItem(
        getPromptHistoryStorageKey(),
        JSON.stringify(['older prompt', entry]),
      );
      await mount();
      act(() => pressHistoryKey('ArrowUp'));
      expect(latest!.getText()).toBe(entry);
      const view = latest!.viewRef.current!;
      act(() => view.dispatch({ selection: { anchor: 2, head: 8 } }));
      act(() => pressHistoryKey(key));
      expect(latest!.getText()).toBe(entry);
    },
  );

  // 【補足】改行を含む履歴エントリの途中行にカーソルがある場合、↑/↓ は行間移動になり履歴を切り替えない。
  it.each(['ArrowUp', 'ArrowDown'] as const)(
    'keeps hard-newline history text while %s moves inside it',
    async (key) => {
      const entry = 'line one\nline two\nline three';
      localStorage.setItem(
        getPromptHistoryStorageKey(),
        JSON.stringify(['older prompt', entry]),
      );
      await mount();
      act(() => latest!.setText('unsent draft'));
      act(() => pressHistoryKey('ArrowUp'));
      const view = latest!.viewRef.current!;
      act(() => view.dispatch({ selection: { anchor: 12 } }));
      act(() => pressHistoryKey(key));
      expect(latest!.getText()).toBe(entry);
    },
  );

  // 【補足】初回マウントで復元した下書きは、カーソルを末尾に置きエディタにフォーカスする。
  // ただし再描画のたびに末尾へ戻してはいけない（ユーザーが動かした位置 3 を保持する）。
  it('places the caret after a draft restored on initial mount', async () => {
    localStorage.setItem(
      getSessionDraftKey('restored-session'),
      'restored draft',
    );

    const mounted = await mount({
      sessionId: 'restored-session',
      atWorkspaceCwd: '/workspace/shared',
    });

    const view = latest!.viewRef.current!;
    expect(view.state.doc.toString()).toBe('restored draft');
    expect(view.state.selection.main.head).toBe(view.state.doc.length);
    expect(document.activeElement).toBe(view.contentDOM);

    act(() => view.dispatch({ selection: { anchor: 3 } }));
    mounted.rerender();
    expect(view.state.selection.main.head).toBe(3);
  });

  // 【補足】貼り付けで入力された "/review" がまだコマンド一覧（catalog）に無くても、
  // allowEmptySlashMenu のときは空のメニューを開いたまま待ち、一覧が届いたら候補を表示する。
  // ユーザーが明示的に閉じた後は、一覧が更新されても勝手に再表示しない。
  it('keeps a pasted unknown slash query open until its catalog arrives', async () => {
    const commands: UseComposerCoreOptions['commands'] = [];
    const mounted = await mount({ commands, allowEmptySlashMenu: true });
    act(() => latest!.insertText('/review'));
    expect(latest!.slashMenu).toMatchObject({ query: 'review', items: [] });
    mounted.setCommands([
      { name: 'review', description: 'Review', source: 'skill' },
    ]);
    expect(latest!.slashMenu?.items[0]?.label).toBe('/review');
    act(() => latest!.closeSlashMenu());
    mounted.setCommands([
      { name: 'review-all', description: 'Review all', source: 'skill' },
    ]);
    expect(latest!.slashMenu).toBeNull();
  });

  // 【補足】"/skills " の後のサブコマンド（スキル一覧）が未ロードでも、空のサブコマンドメニューを開く。
  it.each(['/skills ', '/skills rev'])(
    'opens an unloaded skill catalog for pasted %s',
    async (text) => {
      await mount({ allowEmptySlashMenu: true });
      act(() => latest!.insertText(text));
      expect(latest!.slashMenu).toMatchObject({
        kind: 'subcommand',
        items: [],
      });
    },
  );

  // 【補足】空メニュー表示中でも Escape は従来どおり（preventDefault しない）、Tab はメニューが
  // 受け取って既定動作（フォーカス移動）を止める。
  it.each([
    ['Escape', false],
    ['Tab', true],
  ] as const)(
    'empty menu retains prior %s default behavior',
    async (key, prevented) => {
      await mount({ allowEmptySlashMenu: true });
      act(() => latest!.insertText('/zzz'));
      expect(latest!.slashMenu?.items).toEqual([]);
      const event = new KeyboardEvent('keydown', {
        key,
        code: key,
        bubbles: true,
        cancelable: true,
      });
      act(() => container!.querySelector('.cm-content')!.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(prevented);
    },
  );

  // 【補足】空メニュー表示中の ↑/↓ はメニューが処理し、履歴呼び出しやフッターへのフォーカス移動をしない。
  it.each(['ArrowUp', 'ArrowDown'] as const)(
    'empty menu owns %s instead of recalling history',
    async (key) => {
      const workspaceCwd = '/workspace/empty-menu-arrows';
      localStorage.setItem(
        getPromptHistoryStorageKey(workspaceCwd),
        JSON.stringify(['previous prompt']),
      );
      // ArrowDown's no-menu fall-through is the footer focus handoff.
      // （↓ でメニューが無い場合の動作はフッターへのフォーカス移動なので、onFocusFooter が呼ばれないことで判定する）
      const onFocusFooter = vi.fn(() => true);
      await mount({
        allowEmptySlashMenu: true,
        atWorkspaceCwd: workspaceCwd,
        onFocusFooter,
      });
      act(() => latest!.insertText('/zzz'));
      expect(latest!.slashMenu?.items).toEqual([]);
      const event = new KeyboardEvent('keydown', {
        key,
        code: key,
        bubbles: true,
        cancelable: true,
      });
      act(() => container!.querySelector('.cm-content')!.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(true);
      expect(latest!.viewRef.current!.state.doc.toString()).toBe('/zzz');
      expect(onFocusFooter).not.toHaveBeenCalled();
    },
  );

  // 【補足】Tab でモード切替する設定（cycleModeOnTab）のホストでも、空メニュー表示中の Tab は
  // メニュー側が優先し、onCycleMode を呼ばない。
  it('empty menu owns Tab on a cycle-mode host', async () => {
    const onCycleMode = vi.fn();
    await mount({
      allowEmptySlashMenu: true,
      cycleModeOnTab: true,
      onCycleMode,
    });
    act(() => latest!.insertText('/zzz'));
    expect(latest!.slashMenu?.items).toEqual([]);
    const event = new KeyboardEvent('keydown', {
      key: 'Tab',
      code: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    act(() => container!.querySelector('.cm-content')!.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    expect(onCycleMode).not.toHaveBeenCalled();
    expect(latest!.viewRef.current!.state.doc.toString()).toBe('/zzz');
  });

  // 【補足】コマンド一覧の読み込みが終わり（allowEmptySlashMenu=false）一致が無ければメニューを閉じる。
  it('closes an unmatched menu when catalog loading completes without new commands', async () => {
    const mounted = await mount({ allowEmptySlashMenu: true });
    act(() => latest!.insertText('/zzz'));
    expect(latest!.slashMenu?.items).toEqual([]);
    mounted.setAllowEmptySlashMenu(false);
    expect(latest!.slashMenu).toBeNull();
  });

  // 【補足】遅延ロードのコマンド一覧に一致が無くても、Enter で入力どおり "/review" を送信できる。
  // onSubmit の引数は (本文, 画像, ファイル, 受理コミット関数, 付加情報) の 5 つ。
  it('submits a typed command even when its lazy catalog has no matches', async () => {
    const { onSubmit } = await mount({ allowEmptySlashMenu: true });
    act(() => latest!.insertText('/review'));
    expect(latest!.slashMenu?.items).toEqual([]);
    await act(async () => {
      container!.querySelector('.cm-content')!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          code: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onSubmit).toHaveBeenCalledWith(
      '/review',
      undefined,
      undefined,
      expect.any(Function),
      {
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
      },
    );
  });

  // 【補足】性能テスト: 長い文書でスラッシュメニューを更新するとき、文書全体の文字列化
  // （Text.prototype.toString）を 1 回しか行わないこと。CodeMirror の Text クラスの
  // プロトタイプをスパイして呼び出し回数を数えている。
  it('does not serialize the whole document again for a slash menu refresh', async () => {
    await mount();
    const doc = latest!.viewRef.current!.state.doc;
    const textPrototype = Object.getPrototypeOf(
      Object.getPrototypeOf(doc),
    ) as typeof doc;
    const toString = vi.spyOn(textPrototype, 'toString');

    act(() =>
      latest!.setText(
        `${Array.from({ length: 10_000 }, () => 'draft').join('\n')}\n/`,
      ),
    );

    expect(toString).toHaveBeenCalledOnce();
  });

  // 【補足】2 行目の "/he" を補完する際の置換範囲（from/to）が行内ではなく文書先頭からの絶対位置であること。
  it('keeps slash completion replacement coordinates absolute', async () => {
    await mount({
      commands: [
        {
          name: 'help',
          description: 'Show help',
          source: 'builtin-command',
        },
      ],
    });

    act(() => latest!.setText('context\n/he'));

    expect(latest!.slashMenu).toMatchObject({ from: 8, to: 11 });
    act(() => latest!.acceptSlashCompletion());
    expect(latest!.getText()).toBe('context\n/help ');
  });

  // 【補足】無関係な再描画で localStorage の履歴を読み直さない（getItem 回数が増えない）こと。
  it('does not reread history storage on unrelated rerenders', async () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem');
    const mounted = await mount({
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/a',
    });
    const readsAfterMount = getItem.mock.calls.length;

    mounted.rerender();

    expect(getItem).toHaveBeenCalledTimes(readsAfterMount);
  });

  // 【補足】ワークスペースへのアップロード中（workspaceUploadBusy）は送信不可（canSubmit=false）。
  it('blocks submission while an external ingestion lane is busy', async () => {
    const onSubmit = vi.fn();
    await mount({ onSubmit, workspaceUploadBusy: true });

    act(() => {
      latest!.setText('review the upload');
      latest!.submitText();
    });

    expect(latest!.canSubmit).toBe(false);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  // 【補足】アップロード中は、直前プロンプトの再送（retryLast）や履歴検索からの直接送信も止める。
  it('blocks history retry and search-match submit while an upload is busy', async () => {
    const workspaceCwd = '/workspace/upload-busy';
    localStorage.setItem(
      getPromptHistoryStorageKey(workspaceCwd),
      JSON.stringify(['previous prompt']),
    );
    const onSubmit = vi.fn();
    await mount({
      onSubmit,
      sessionId: 'session-upload-busy',
      atWorkspaceCwd: workspaceCwd,
      workspaceUploadBusy: true,
    });

    act(() => latest!.retryLast());
    expect(onSubmit).not.toHaveBeenCalled();

    act(() => latest!.searchState.openHistorySearch());
    expect(latest!.searchState.searchMatches).toEqual(['previous prompt']);
    act(() => latest!.searchState.submitSearchMatch('previous prompt'));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  // 【補足】ワークスペース別履歴がまだ無い間は、ワークスペース非依存の旧履歴（legacy）を使う。
  // 旧履歴から呼び出して送信すると、それがワークスペース別履歴の最初のエントリとして保存される。
  it('falls back to legacy prompt history until the workspace has its own history', async () => {
    localStorage.setItem(
      getPromptHistoryStorageKey(),
      JSON.stringify(['legacy prompt']),
    );
    await mount({
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/a',
    });

    act(() => pressHistoryKey('ArrowUp'));
    expect(latest!.getText()).toBe('legacy prompt');

    act(() => latest!.submitText());
    expect(
      JSON.parse(
        localStorage.getItem(getPromptHistoryStorageKey('/workspace/a')) ??
          '[]',
      ),
    ).toEqual(['legacy prompt']);

    act(() => {
      latest!.setText('workspace prompt');
      latest!.submitText();
    });
    expect(
      JSON.parse(
        localStorage.getItem(getPromptHistoryStorageKey('/workspace/a')) ??
          '[]',
      ),
    ).toEqual(['legacy prompt', 'workspace prompt']);
  });

  // 【補足】履歴はワークスペースごとに分離され、ワークスペースが変われば読み直されること。
  it('isolates prompt history by workspace and reloads it when the workspace changes', async () => {
    const mounted = await mount({
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/a',
    });

    act(() => {
      latest!.setText('prompt from a');
      latest!.submitText();
    });

    mounted.switchSession('session-b', '/workspace/b');
    act(() => {
      latest!.setText('prompt from b');
      latest!.submitText();
      pressHistoryKey('ArrowUp');
    });
    expect(latest!.getText()).toBe('prompt from b');

    mounted.switchSession('session-a', '/workspace/a');
    act(() => pressHistoryKey('ArrowUp'));
    expect(latest!.getText()).toBe('prompt from a');

    expect(
      JSON.parse(
        localStorage.getItem(getPromptHistoryStorageKey('/workspace/a')) ??
          '[]',
      ),
    ).toEqual(['prompt from a']);
    expect(
      JSON.parse(
        localStorage.getItem(getPromptHistoryStorageKey('/workspace/b')) ??
          '[]',
      ),
    ).toEqual(['prompt from b']);
  });

  // 【補足】standalone スコープ（composerScopeKey 指定 + disableLegacyHistoryFallback）では
  // 旧履歴へのフォールバックをせず、そのスコープ専用の履歴だけを使う。
  it('isolates standalone history without falling back to legacy workspace prompts', async () => {
    const scope = 'standalone';
    localStorage.setItem(
      getPromptHistoryStorageKey(),
      JSON.stringify(['legacy workspace prompt']),
    );
    await mount({
      sessionId: 'session-a',
      composerScopeKey: scope,
      disableLegacyHistoryFallback: true,
    });

    act(() => pressHistoryKey('ArrowUp'));
    expect(latest!.getText()).toBe('');

    act(() => {
      latest!.setText('standalone prompt');
      latest!.submitText();
      pressHistoryKey('ArrowUp');
    });
    expect(latest!.getText()).toBe('standalone prompt');
    expect(
      JSON.parse(
        localStorage.getItem(getPromptHistoryStorageKey(scope)) ?? '[]',
      ),
    ).toEqual(['standalone prompt']);
  });

  // 【補足】Live スコープではフォールバックを無効にしていないため、旧履歴が引き続き使える。
  it('keeps legacy prompt history available in the Live scope', async () => {
    localStorage.setItem(
      getPromptHistoryStorageKey(),
      JSON.stringify(['legacy Live prompt']),
    );
    await mount({
      sessionId: 'session-a',
      composerScopeKey: 'live',
      disableLegacyHistoryFallback: false,
    });

    act(() => pressHistoryKey('ArrowUp'));
    expect(latest!.getText()).toBe('legacy Live prompt');
  });

  // 【補足】セッションを切り替えると履歴の「現在位置」はリセットされる（新セッションでの ↑ は最新から）。
  // 戻ったときには元セッションの下書き "draft a" が復元される。
  it('resets history navigation when the session changes', async () => {
    const mounted = await mount({
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/shared',
    });

    act(() => {
      latest!.setText('oldest');
      latest!.submitText();
      latest!.setText('newest');
      latest!.submitText();
      latest!.setText('draft a');
      pressHistoryKey('ArrowUp');
    });
    expect(latest!.getText()).toBe('newest');

    mounted.switchSession('session-b', '/workspace/shared');
    act(() => pressHistoryKey('ArrowUp'));
    expect(latest!.getText()).toBe('newest');

    mounted.switchSession('session-a', '/workspace/shared');
    expect(latest!.getText()).toBe('draft a');
  });

  // 【補足】未送信テキストはセッションごとに保存・復元され、送信（受理）されたら下書きキーが削除される。
  it('restores unsent text for each session and clears accepted drafts', async () => {
    const mounted = await mount({
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/shared',
    });

    act(() => latest!.setText('draft a'));
    mounted.switchSession('session-b', '/workspace/shared');
    expect(latest!.getText()).toBe('');

    act(() => latest!.setText('draft b'));
    mounted.switchSession('session-a', '/workspace/shared');
    expect(latest!.getText()).toBe('draft a');

    mounted.switchSession('session-b', '/workspace/shared');
    expect(latest!.getText()).toBe('draft b');

    act(() => latest!.submitText());
    expect(localStorage.getItem(getSessionDraftKey('session-b'))).toBeNull();
  });

  // 【補足】ファイルタグ（inline: 本文中チップ / top: 入力欄上部のチップ）の metadata
  // （managedFile の本文・BOM・CRLF・ハッシュ等）が、保存→アンマウント→再マウントで欠けずに復元され、
  // 送信時の inputAnnotations にそのまま載ることを検証する。persistFileReferences=true が必要。
  it.each(['inline', 'top'] as const)(
    'persists complete selected-file metadata through a real %s draft remount',
    async (placement) => {
      const tag = {
        id: 'file:a.ts',
        kind: 'file' as const,
        value: 'a.ts',
        serialized: '@a.ts',
        metadata: {
          managedFile: {
            text: '\uFEFF你好\r\noriginal bytes',
            sha256: 'frozen',
            source: 'session-a',
          },
        },
      };
      await mount({ sessionId: 'session-a', persistFileReferences: true });
      act(() => {
        latest!.setText('explain');
        latest!.addTags([tag], { placement, position: 'end' });
        window.dispatchEvent(new Event('pagehide'));
      });
      act(() => root!.unmount());
      root = null;
      container?.remove();
      container = null;
      const { onSubmit } = await mount({
        sessionId: 'session-a',
        persistFileReferences: true,
      });
      if (placement === 'inline')
        expect(getInlineComposerTags(latest!.viewRef.current!)).toEqual([tag]);
      else expect(latest!.composerTags).toEqual([tag]);
      act(() => latest!.submitText());
      expect(onSubmit.mock.calls[0]?.[4]).toMatchObject({
        inputAnnotations: [
          expect.objectContaining({
            reference: expect.objectContaining({ metadata: tag.metadata }),
          }),
        ],
      });
      expect(localStorage.getItem(getSessionDraftKey('session-a'))).toBeNull();
    },
  );

  // 【補足】送信・クリア・タグだけクリアの直後にアンマウントしても、pagehide で保存済みだった
  // ファイル metadata が下書きとして復活しないこと（clearTags のときは本文だけが残る）。
  it.each(['submit', 'clear', 'clearTags'] as const)(
    'does not resurrect selected-file metadata after %s and immediate unmount',
    async (action) => {
      await mount({ sessionId: 'session-a', persistFileReferences: true });
      act(() => {
        latest!.setText('explain');
        latest!.addTags(
          [
            {
              id: 'file:a',
              kind: 'file',
              serialized: '@a',
              metadata: { managedFile: { text: 'selected bytes' } },
            },
          ],
          { placement: 'top' },
        );
      });
      act(() => window.dispatchEvent(new Event('pagehide')));
      act(() => {
        if (action === 'submit') latest!.submitText();
        else
          latest!.clear(
            action === 'clearTags' ? { text: false, tags: true } : undefined,
          );
        root!.unmount();
        root = null;
      });
      expect(localStorage.getItem(getSessionDraftKey('session-a'))).toBe(
        action === 'clearTags' ? 'explain' : null,
      );
    },
  );

  // 【補足】再読み込みで復元したスナップショット下書きを、ホスト側の handle.clear()
  // （保留中の送信が受理された後の後始末）で消した場合、localStorage からも消えること。
  it('clears a reloaded snapshot draft after an accepted pending replay', async () => {
    await mount({ sessionId: 'session-a', persistFileReferences: true });
    act(() => {
      latest!.setText('explain');
      latest!.addTags(
        [
          {
            id: 'file:a',
            kind: 'file',
            serialized: '@a',
            metadata: { managedFile: { text: 'frozen bytes' } },
          },
        ],
        { placement: 'top' },
      );
    });
    act(() => window.dispatchEvent(new Event('pagehide')));
    act(() => root!.unmount());
    root = null;
    container?.remove();
    container = null;
    await mount({ sessionId: 'session-a', persistFileReferences: true });
    expect(latest!.composerTags).toHaveLength(1);
    act(() => {
      latest!.handle.clear();
      root!.unmount();
      root = null;
    });
    expect(localStorage.getItem(getSessionDraftKey('session-a'))).toBeNull();
  });

  // 【補足】セッション未割当の「新規タスク」下書きはワークスペース単位で保存される。
  // 1. 入力後 2 秒のデバウンス（1999ms では未保存、2000ms で保存）
  // 2. セッション切替時・アンマウント時には即座にフラッシュ
  // 3. 別ワークスペースでは空、元のワークスペースに戻ると復元
  it('restores an unsent new-task draft after leaving and returning', async () => {
    vi.useFakeTimers();
    const workspaceCwd = '/workspace/shared';
    const mounted = await mount({ atWorkspaceCwd: workspaceCwd });

    act(() => latest!.setText('new task draft still typing'));
    expect(
      localStorage.getItem(getPendingTaskDraftKey(workspaceCwd)),
    ).toBeNull();
    act(() => vi.advanceTimersByTime(1999));
    expect(
      localStorage.getItem(getPendingTaskDraftKey(workspaceCwd)),
    ).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(localStorage.getItem(getPendingTaskDraftKey(workspaceCwd))).toBe(
      'new task draft still typing',
    );

    act(() => latest!.setText('draft flushed on switch'));
    mounted.switchSession('session-a', workspaceCwd);
    expect(latest!.getText()).toBe('');
    expect(localStorage.getItem(getPendingTaskDraftKey(workspaceCwd))).toBe(
      'draft flushed on switch',
    );

    mounted.switchSession(undefined, '/workspace/other');
    expect(latest!.getText()).toBe('');

    mounted.switchSession(undefined, workspaceCwd);
    expect(latest!.getText()).toBe('draft flushed on switch');

    act(() => latest!.setText('draft flushed on unmount'));
    act(() => root?.unmount());
    expect(localStorage.getItem(getPendingTaskDraftKey(workspaceCwd))).toBe(
      'draft flushed on unmount',
    );
    container?.remove();
    root = null;
    container = null;
    latest = null;

    await mount({ atWorkspaceCwd: workspaceCwd });
    expect(latest!.getText()).toBe('draft flushed on unmount');
  });

  // 【補足】ワークスペース未確定（atWorkspaceCwd 無し）の間に打った下書きはメモリに保持し、
  // ワークスペースが決まった時点でそのキーへ保存する。空パスのキー（別ワークスペース由来）は触らない。
  it('keeps an unscoped new-task draft in memory until its workspace resolves', async () => {
    localStorage.setItem(
      'qwen-web-shell-pending-task-draft:',
      'draft from another workspace',
    );
    const mounted = await mount();

    expect(latest!.getText()).toBe('');
    act(() => latest!.setText('current pending draft'));

    mounted.switchSession(undefined, '/workspace/current');

    expect(latest!.getText()).toBe('current pending draft');
    expect(
      localStorage.getItem(getPendingTaskDraftKey('/workspace/current')),
    ).toBe('current pending draft');
    expect(localStorage.getItem('qwen-web-shell-pending-task-draft:')).toBe(
      'draft from another workspace',
    );
  });

  // 【補足】確定したワークスペースに古い保存済み下書きがあっても、メモリ上の新しい入力を優先する。
  it('keeps newer unscoped input when the resolved workspace has an older draft', async () => {
    const workspaceCwd = '/workspace/current';
    localStorage.setItem(
      getPendingTaskDraftKey(workspaceCwd),
      'older persisted draft',
    );
    const mounted = await mount();

    act(() => latest!.setText('newer in-memory draft'));
    mounted.switchSession(undefined, workspaceCwd);

    expect(latest!.getText()).toBe('newer in-memory draft');
    expect(localStorage.getItem(getPendingTaskDraftKey(workspaceCwd))).toBe(
      'newer in-memory draft',
    );
  });

  // 【補足】プログラムによる切替でセッション・ワークスペースが一旦両方未定になった（入力は空）後、
  // ワークスペースが確定したら、そのワークスペースに保存済みの下書きを復元する。
  it('restores an older workspace draft after a programmatic unscoped reset', async () => {
    const workspaceCwd = '/workspace/current';
    localStorage.setItem(
      getPendingTaskDraftKey(workspaceCwd),
      'persisted workspace draft',
    );
    const mounted = await mount({
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/a',
    });

    mounted.switchSession(undefined, undefined);
    mounted.switchSession(undefined, workspaceCwd);

    expect(latest!.getText()).toBe('persisted workspace draft');
  });

  // 【補足】送信の「受理」は非同期: onSubmit が false を返すと入力は即クリアされず、
  // ホストが後で commitAccepted（ComposerSubmitCommit）を呼んだ時点で履歴登録・下書き削除が行われる。
  // このテストは新規タスクでセッションが割り当てられた後にコミットしても、元ワークスペースの
  // 履歴に登録され、新規タスク下書きが削除されることを確認する。
  it('commits a new-task prompt after its session is allocated', async () => {
    let commitPrompt: ComposerSubmitCommit | undefined;
    const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
      (_text, _images, _files, commitAccepted) => {
        commitPrompt = commitAccepted;
        return false;
      },
    );
    const workspaceCwd = '/workspace/new-task';
    const mounted = await mount({ onSubmit, atWorkspaceCwd: workspaceCwd });

    act(() => {
      latest!.setText('first prompt');
      latest!.submitText();
    });
    mounted.switchSession('session-created', workspaceCwd);
    expect(latest!.getText()).toBe('');

    act(() => commitPrompt?.());

    expect(
      JSON.parse(
        localStorage.getItem(getPromptHistoryStorageKey(workspaceCwd)) ?? '[]',
      ),
    ).toEqual(['first prompt']);
    expect(
      localStorage.getItem(getPendingTaskDraftKey(workspaceCwd)),
    ).toBeNull();
  });

  // 【補足】キュー投入された（遅延受理の）プロンプトは、コミットされるまで入力欄に残り履歴にも入らない。
  // コミット関数を 2 回呼んでも履歴登録は 1 回だけ（冪等）で、古い保存下書きも消える。
  it('commits a delayed queued prompt to history exactly once', async () => {
    let commitQueuedPrompt: ComposerSubmitCommit | undefined;
    const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
      (_text, _images, _files, commitAccepted) => {
        commitQueuedPrompt = commitAccepted;
        return false;
      },
    );
    await mount({
      onSubmit,
      sessionId: 'queued-session',
      atWorkspaceCwd: '/workspace/queue',
    });

    act(() => latest!.setText('stale saved draft'));
    act(() => blurEditor());
    expect(localStorage.getItem(getSessionDraftKey('queued-session'))).toBe(
      'stale saved draft',
    );

    act(() => {
      latest!.setText('queued prompt');
      latest!.submitText();
    });
    expect(latest!.getText()).toBe('queued prompt');
    expect(
      localStorage.getItem(getPromptHistoryStorageKey('/workspace/queue')),
    ).toBeNull();

    act(() => {
      commitQueuedPrompt?.();
      commitQueuedPrompt?.();
    });
    expect(latest!.getText()).toBe('');
    expect(
      JSON.parse(
        localStorage.getItem(getPromptHistoryStorageKey('/workspace/queue')) ??
          '[]',
      ),
    ).toEqual(['queued prompt']);
    expect(
      localStorage.getItem(getSessionDraftKey('queued-session')),
    ).toBeNull();
  });

  // 【補足】受理前にユーザーが新しい入力・タグを追加していたら、遅延受理でそれを消さない
  // （消すのは「送信したときの内容」のままの場合だけ）。新しい入力はデバウンス後に下書き保存される。
  it('does not clear newer input when a prompt is accepted in the same session', async () => {
    vi.useFakeTimers();
    let commitQueuedPrompt: ComposerSubmitCommit | undefined;
    const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
      (_text, _images, _files, commitAccepted) => {
        commitQueuedPrompt = commitAccepted;
        return false;
      },
    );
    await mount({
      onSubmit,
      sessionId: 'queued-session',
      atWorkspaceCwd: '/workspace/queue',
    });

    act(() => {
      latest!.setText('queued prompt');
      latest!.submitText();
      latest!.setText('newer draft');
      latest!.addTags([
        {
          id: 'newer-tag',
          value: 'newer tag',
          serialized: '@newer-tag',
        },
      ]);
    });
    act(() => commitQueuedPrompt?.());

    expect(latest!.getText()).toBe('newer draft');
    expect(latest!.composerTags).toEqual([
      expect.objectContaining({ id: 'newer-tag' }),
    ]);
    expect(
      JSON.parse(
        localStorage.getItem(getPromptHistoryStorageKey('/workspace/queue')) ??
          '[]',
      ),
    ).toEqual(['queued prompt']);

    act(() => vi.advanceTimersByTime(2000));
    expect(localStorage.getItem(getSessionDraftKey('queued-session'))).toBe(
      'newer draft',
    );
  });

  // 【補足】同じ文字列を打ち直した場合も「別の入力」として扱い、遅延受理で消さない
  // （文字列比較ではなく編集の同一性で判定していることの確認）。
  it('does not clear retyped identical input after delayed acceptance', async () => {
    let commitQueuedPrompt: ComposerSubmitCommit | undefined;
    const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
      (_text, _images, _files, commitAccepted) => {
        commitQueuedPrompt = commitAccepted;
        return false;
      },
    );
    await mount({
      onSubmit,
      sessionId: 'queued-session',
      atWorkspaceCwd: '/workspace/queue',
    });

    act(() => {
      latest!.setText('same text');
      latest!.submitText();
      latest!.setText('');
      latest!.setText('same text');
    });
    act(() => commitQueuedPrompt?.());

    expect(latest!.getText()).toBe('same text');
  });

  // 【補足】セッション A で送信→B に切替→A のプロンプトが受理、という順でも B の下書きは消さない。
  // 履歴は A のワークスペースにだけ登録される。
  it('does not clear the next session when a delayed prompt is accepted', async () => {
    let commitQueuedPrompt: ComposerSubmitCommit | undefined;
    const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
      (_text, _images, _files, commitAccepted) => {
        commitQueuedPrompt = commitAccepted;
        return false;
      },
    );
    const mounted = await mount({
      onSubmit,
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/a',
    });

    act(() => {
      latest!.setText('queued in a');
      latest!.submitText();
    });
    mounted.switchSession('session-b', '/workspace/b');
    act(() => latest!.setText('draft b'));
    act(() => commitQueuedPrompt?.());

    expect(latest!.getText()).toBe('draft b');
    expect(localStorage.getItem(getSessionDraftKey('session-b'))).toBeNull();
    act(() => blurEditor());
    expect(localStorage.getItem(getSessionDraftKey('session-b'))).toBe(
      'draft b',
    );
    expect(
      JSON.parse(
        localStorage.getItem(getPromptHistoryStorageKey('/workspace/a')) ??
          '[]',
      ),
    ).toEqual(['queued in a']);
    expect(
      localStorage.getItem(getPromptHistoryStorageKey('/workspace/b')),
    ).toBeNull();
  });

  // 【補足】同じワークスペース内の別セッションにいても、遅延受理したプロンプトはメモリ上の履歴に即反映され、
  // ↑ で呼び出せる。
  it('updates in-memory history for a delayed prompt in the same workspace', async () => {
    vi.useFakeTimers();
    let commitQueuedPrompt: ComposerSubmitCommit | undefined;
    const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
      (_text, _images, _files, commitAccepted) => {
        commitQueuedPrompt = commitAccepted;
        return false;
      },
    );
    const mounted = await mount({
      onSubmit,
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/shared',
    });

    act(() => {
      latest!.setText('queued in a');
      latest!.submitText();
    });
    mounted.switchSession('session-b', '/workspace/shared');
    act(() => latest!.setText('draft b'));
    act(() => commitQueuedPrompt?.());
    act(() => pressHistoryKey('ArrowUp'));

    expect(latest!.getText()).toBe('queued in a');
    act(() => vi.advanceTimersByTime(2000));
    expect(localStorage.getItem(getSessionDraftKey('session-b'))).toBe(
      'draft b',
    );
  });

  // 【補足】セッション/ワークスペースが変わったら開いていた履歴検索を閉じ、検索結果も空にする。
  it('closes history search when the session or workspace changes', async () => {
    const mounted = await mount({
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/a',
    });
    act(() => {
      latest!.setText('prompt from a');
      latest!.submitText();
      latest!.searchState.openHistorySearch();
    });
    expect(latest!.searchState.searchMode).toBe(true);
    expect(latest!.searchState.searchMatches).toEqual(['prompt from a']);

    mounted.switchSession('session-b', '/workspace/b');
    expect(latest!.searchState.searchMode).toBe(false);
    expect(latest!.searchState.searchMatches).toEqual([]);
  });

  // 【補足】デスクトップの履歴検索ではスラッシュコマンドを候補から除外する。
  it('keeps submitted slash commands out of desktop history search matches', async () => {
    const workspaceCwd = '/workspace/desktop-slash-filter';
    localStorage.setItem(
      getPromptHistoryStorageKey(workspaceCwd),
      JSON.stringify(['/theme dark', 'plain prompt']),
    );
    await mount({
      sessionId: 'session-desktop-slash',
      atWorkspaceCwd: workspaceCwd,
    });

    act(() => latest!.searchState.openHistorySearch());
    // The desktop panel hides slash entries because the slash completion
    // menu re-offers them; only the touch backend lists them (pinned by the
    // mobile suite).
    // デスクトップのパネルではスラッシュ入力は非表示にする。スラッシュ補完メニューが再提示してくれるため。
    // 一覧に出すのはタッチ用バックエンドだけ（モバイル側のテストスイートで固定されている）。
    expect(latest!.searchState.searchMatches).toEqual(['plain prompt']);
  });

  // 【補足】履歴パネルから呼び出して（下書きを復元せず）閉じた直後にセッションを切り替えても、
  // 保存済みの下書き "my draft" を呼び出し中の履歴テキストで上書きしないこと。
  it('keeps the stored draft when a history panel recall is followed by a session switch', async () => {
    const mounted = await mount({
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/panel-recall',
    });
    act(() => {
      latest!.setText('older saved input');
      latest!.submitText();
      latest!.setText('my draft');
    });
    act(() => blurEditor());
    expect(localStorage.getItem(getSessionDraftKey('session-a'))).toBe(
      'my draft',
    );

    act(() => latest!.searchState.openHistorySearch());
    act(() => latest!.searchState.restoreSearchMatch!('older saved input'));
    expect(latest!.getText()).toBe('older saved input');
    // The panel click flow closes without restoring the pre-search draft.
    // パネルのクリック操作では、検索前の下書きを戻さずに閉じる。
    act(() => latest!.searchState.closeSearch(false));

    mounted.switchSession('session-b', '/workspace/panel-recall');
    expect(localStorage.getItem(getSessionDraftKey('session-a'))).toBe(
      'my draft',
    );

    mounted.switchSession('session-a', '/workspace/panel-recall');
    expect(latest!.getText()).toBe('my draft');
  });

  // 【補足】タブが非表示（visibilitychange で hidden）になったときやページ離脱（pagehide）時は、
  // デバウンスを待たずに下書きを localStorage へ即時保存する（ブラウザが突然閉じられても失わないため）。
  // document.visibilityState は読み取り専用なので Object.defineProperty で一時的に上書きしている。
  it('flushes the draft to localStorage on visibilitychange and pagehide', async () => {
    vi.useFakeTimers();
    await mount({
      sessionId: 'vis-session',
      atWorkspaceCwd: '/workspace/vis',
    });

    act(() => latest!.setText('draft before hide'));
    expect(localStorage.getItem(getSessionDraftKey('vis-session'))).toBeNull();

    const originalVisibility = document.visibilityState;
    Object.defineProperty(document, 'visibilityState', {
      value: 'hidden',
      configurable: true,
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(localStorage.getItem(getSessionDraftKey('vis-session'))).toBe(
      'draft before hide',
    );

    act(() => latest!.setText('draft before pagehide'));
    act(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide'));
    });
    expect(localStorage.getItem(getSessionDraftKey('vis-session'))).toBe(
      'draft before pagehide',
    );

    Object.defineProperty(document, 'visibilityState', {
      value: originalVisibility,
      configurable: true,
    });
  });
});

// 【補足】貼り付け（paste）・キー入力の横取り・ファイル取り込み（ingest）・下書き添付の保存のテスト群。
// 貼り付けイベントは jsdom では clipboardData を持たないため、各テストで new Event('paste') に
// Object.defineProperty で clipboardData の偽物（files / items / types / getData）を生やして送っている。
// 長いテキストの貼り付けは「折りたたみ（fold）」され、本文に入れずに .txt 添付カード（pastedFiles）になる。
describe('useComposerCore paste', () => {
  // 【補足】クリップボードに「画像 URL のテキスト」と「画像ファイル」が両方ある場合の判定:
  // URL だけ（前後の空白は可）かつ画像がちょうど 1 枚なら、URL はその画像の代替テキストとみなして
  // 画像添付にする（attach: true）。URL 以外の文字を含む・画像 0 枚・2 枚以上の場合は編集用テキストとして貼る。
  // どちらでも警告通知（onImageIngestionNotice）は出さない。
  it.each([
    { text: 'https://example.com/image.png', images: 1, attach: true },
    { text: ' http://example.com/image.png ', images: 1, attach: true },
    {
      text: 'PPT text with https://example.com/image.png',
      images: 1,
      attach: false,
    },
    {
      text: 'https://example.com/image.png\ncaption',
      images: 1,
      attach: false,
    },
    { text: 'https://example.com/image.png', images: 0, attach: false },
    { text: 'https://example.com/image.png', images: 2, attach: false },
  ])(
    'distinguishes image URLs from editable text: $text / $images images',
    async ({ text, images, attach }) => {
      const onImageIngestionNotice = vi.fn();
      await mount({ onImageIngestionNotice });
      const files = Array.from(
        { length: images },
        () => new File(['png'], 'image.png', { type: 'image/png' }),
      );
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', {
        value: {
          files,
          items: [],
          types: images ? ['Files', 'text/plain'] : ['text/plain'],
          getData: (type: string) => (type === 'text/plain' ? text : ''),
        },
      });
      act(() => container!.querySelector('.cm-content')!.dispatchEvent(event));
      await waitForImageIngestion();

      expect(latest!.getText()).toBe(attach ? '' : text);
      expect(latest!.pastedImages).toHaveLength(attach ? 1 : 0);
      expect(onImageIngestionNotice).not.toHaveBeenCalled();
    },
  );

  // 【補足】コマンド入力中（"/fork " や "!curl " の後）に画像 URL を貼った場合は、コマンドの引数として
  // テキストのまま入れ、画像添付にはしない。送信時も画像（第 2 引数）は undefined。
  it.each(['/fork ', '  /extensions install ', '!curl '])(
    'keeps image URL arguments inline in command drafts: %s',
    async (draft) => {
      const { onSubmit } = await mount();
      act(() => {
        latest!.setText(draft);
        latest!.viewRef.current!.dispatch({
          selection: { anchor: draft.length },
        });
      });
      const text = 'https://example.com/image.png';
      const image = new File(['png'], 'image.png', { type: 'image/png' });
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', {
        value: {
          files: [image],
          items: [],
          types: ['Files', 'text/plain'],
          getData: () => text,
        },
      });
      act(() => container!.querySelector('.cm-content')!.dispatchEvent(event));
      await waitForImageIngestion();
      expect(latest!.getText()).toBe(draft + text);
      expect(latest!.pastedImages).toEqual([]);
      act(() => latest!.submitText());
      expect(onSubmit.mock.calls[0]![0]).toBe((draft + text).trim());
      expect(onSubmit.mock.calls[0]![1]).toBeUndefined();
    },
  );

  // 【補足】入力欄が無効・シェルモード・添付不可・入力面の別コントロール宛て、のいずれでも
  // 画像は取り込まず URL テキストを編集可能なまま残す。別コントロール宛てでは preventDefault もしない
  // （そのコントロール自身の貼り付け動作を邪魔しない）。
  it.each(['disabled', 'shell', 'attachments-disabled', 'other-control'])(
    'keeps URL text editable for %s',
    async (mode) => {
      await mount({
        disabled: mode === 'disabled',
        attachmentsEnabled: mode !== 'attachments-disabled',
      });
      if (mode === 'shell') act(() => latest!.toggleShellMode());
      const text = 'https://example.com/image.png';
      const image = new File(['png'], 'image.png', { type: 'image/png' });
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', {
        value: {
          files: [image],
          items: [],
          types: ['Files', 'text/plain'],
          getData: () => text,
        },
      });
      const target = container!.querySelector(
        mode === 'other-control'
          ? '[data-testid="composer-surface-input"]'
          : '.cm-content',
      )!;
      act(() => target.dispatchEvent(event));
      await waitForImageIngestion();
      expect(latest!.pastedImages).toEqual([]);
      expect(latest!.pendingImageBatchCount).toBe(0);
      if (mode === 'shell' || mode === 'attachments-disabled') {
        expect(latest!.getText()).toBe(text);
      }
      if (mode === 'other-control') expect(event.defaultPrevented).toBe(false);
    },
  );

  // 【補足】types に 'Files' があるのに実体のファイルが 0 件（OS やブラウザが渡せなかった）場合、
  // 黙って無視せず「1 件のファイルが利用できずスキップした」と警告通知する。
  it('warns when a paste advertises files without exposing any file', async () => {
    const onImageIngestionNotice = vi.fn();
    await mount({ onImageIngestionNotice });
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: { files: [], items: [], types: ['Files'], getData: () => '' },
    });
    act(() => container!.querySelector('.cm-content')!.dispatchEvent(event));
    await waitForImageIngestion();
    expect(latest!.pastedImages).toEqual([]);
    expect(onImageIngestionNotice).toHaveBeenCalledOnce();
    expect(onImageIngestionNotice).toHaveBeenCalledWith(
      'warning',
      '1 file(s) were unavailable and skipped.',
    );
  });

  // 【補足】PowerPoint などはテキストをコピーすると同じ内容の画像（プレビュー）もクリップボードに載せる。
  // その場合は画像ではなく編集可能なテキストとして貼り付けることを確認する（中国語テキストで実例を再現）。
  // expect.soft は失敗しても後続の検証を続けるソフトアサーション。
  it('pastes editable text when PPT clipboard also includes an image', async () => {
    const { onSubmit } = await mount();
    const text = '第一季度收入增长 20%\n请改写这段文字。';
    const image = new File(['png'], 'ppt-text.png', { type: 'image/png' });
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files: [image],
        items: [
          { kind: 'file', type: 'image/png', getAsFile: () => image },
          { kind: 'string', type: 'text/plain', getAsFile: () => null },
        ],
        types: ['Files', 'text/plain'],
        getData: (type: string) => (type === 'text/plain' ? text : ''),
      },
    });

    act(() => {
      container!.querySelector('.cm-content')!.dispatchEvent(event);
    });
    await waitForImageIngestion();

    expect.soft(latest!.getText()).toBe(text);
    expect.soft(latest!.pastedImages).toEqual([]);

    act(() => latest!.submitText());
    expect(onSubmit).toHaveBeenCalledWith(
      text,
      undefined,
      undefined,
      expect.any(Function),
      {
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
      },
    );
  });

  // 【補足】短いテキスト（20 行）は折りたたまず、そのままエディタに入る。
  it('lets short plain text paste directly into the editor', async () => {
    await mount();
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files: [],
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
        types: ['text/plain'],
        getData: () => 'line\n'.repeat(20),
      },
    });

    act(() => {
      container!.querySelector('.cm-content')!.dispatchEvent(event);
    });

    expect(latest!.getText()).toBe('line\n'.repeat(20));
    expect(latest!.pastedFiles).toEqual([]);
  });

  // 【補足】長いテキストでも、選択範囲の置換になる貼り付けや、シェル（"!"）・スラッシュコマンドの
  // 本文になる貼り付けは折りたたまずインラインのまま入れる（コマンドの一部を添付にすると意味が変わるため）。
  // from/to は貼り付け前の選択範囲。
  it.each([
    { draft: 'old draft', from: 0, to: 9, paste: 'x'.repeat(8000) },
    { draft: '', from: 0, to: 0, paste: '!echo ' + 'x'.repeat(8000) },
    { draft: '', from: 0, to: 0, paste: '/fork ' + 'x'.repeat(8000) },
    { draft: '/fork ', from: 6, to: 6, paste: 'x'.repeat(8000) },
    { draft: '/clear', from: 0, to: 0, paste: 'x'.repeat(8000) },
    { draft: '/fork do something', from: 0, to: 0, paste: 'x'.repeat(8000) },
    { draft: '!echo hi', from: 0, to: 0, paste: 'x'.repeat(8000) },
    { draft: '  !echo ', from: 8, to: 8, paste: 'x'.repeat(8000) },
  ])(
    'keeps replacement and command pastes inline: $draft',
    async ({ draft, from, to, paste }) => {
      const { onSubmit } = await mount();
      act(() => {
        latest!.setText(draft);
        latest!.viewRef.current!.dispatch({
          selection: { anchor: from, head: to },
        });
      });
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', {
        value: { getData: () => paste },
      });
      act(() => {
        container!.querySelector('.cm-content')!.dispatchEvent(event);
      });
      const expected = draft.slice(0, from) + paste + draft.slice(to);
      expect(latest!.getText()).toBe(expected);
      expect(latest!.pastedFiles).toEqual([]);
      act(() => latest!.submitText());
      expect(onSubmit.mock.calls[0]![0]).toBe(expected.trim());
      expect(onSubmit.mock.calls[0]![2]).toBeUndefined();
    },
  );

  // 【補足】200 行の長文はカード化され、先頭の語から生成した名前（"line line ….txt"）の text/plain 添付になる。
  it('folds a long plain text paste into an attachment card', async () => {
    await mount();
    const text = 'line\n'.repeat(200);
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files: [],
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
        types: ['text/plain'],
        getData: () => text,
      },
    });

    act(() => {
      container!.querySelector('.cm-content')!.dispatchEvent(event);
    });

    expect(latest!.getText()).toBe('');
    expect(latest!.pastedFiles).toEqual([
      {
        name: 'line line line line line….txt',
        media_type: 'text/plain',
        text,
        size: text.length,
      },
    ]);
  });

  // 【補足】改行が無くても 8,000 文字の 1 行（minify された JSON など）はカード化する。
  it('folds a single minified line into a card', async () => {
    await mount();
    const text = 'x'.repeat(8_000);
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files: [],
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
        types: ['text/plain'],
        getData: () => text,
      },
    });

    act(() => {
      container!.querySelector('.cm-content')!.dispatchEvent(event);
    });

    expect.soft(latest!.getText()).toBe('');
    expect.soft(latest!.pastedFiles).toHaveLength(1);
  });

  // 【補足】添付が使えない（attachmentsEnabled=false）ときは長文でもインラインに入れる。
  it('keeps inline when attachments are unavailable', async () => {
    await mount({ attachmentsEnabled: false });
    const text = 'line\n'.repeat(200);
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files: [],
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
        types: ['text/plain'],
        getData: () => text,
      },
    });

    act(() => {
      container!.querySelector('.cm-content')!.dispatchEvent(event);
    });

    expect.soft(latest!.getText()).toBe(text);
    expect.soft(latest!.pastedFiles).toEqual([]);
  });

  // 【補足】長文テキストと画像が両方ある場合、テキストを折りたたみ、画像（同内容のプレビュー）は取り込まない。
  it('folds the text and skips the image when both are on the clipboard', async () => {
    await mount();
    const text = 'line\n'.repeat(200);
    const image = new File(['png'], 'shot.png', { type: 'image/png' });
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files: [image],
        items: [
          { kind: 'file', type: 'image/png', getAsFile: () => image },
          { kind: 'string', type: 'text/plain', getAsFile: () => null },
        ],
        types: ['Files', 'text/plain'],
        getData: (type: string) => (type === 'text/plain' ? text : ''),
      },
    });

    act(() => {
      container!.querySelector('.cm-content')!.dispatchEvent(event);
    });
    await waitForImageIngestion();

    expect.soft(latest!.getText()).toBe('');
    expect.soft(latest!.pastedImages).toEqual([]);
    expect.soft(latest!.pastedFiles).toHaveLength(1);
  });

  // 【補足】折りたたんだ貼り付けは送信時に onSubmit の第 3 引数（ファイル）として、入力した本文と一緒に渡る。
  it('submits a folded paste as an attachment alongside the typed text', async () => {
    const { onSubmit } = await mount();
    const text = 'line\n'.repeat(200);
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files: [],
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
        types: ['text/plain'],
        getData: () => text,
      },
    });
    act(() => {
      container!.querySelector('.cm-content')!.dispatchEvent(event);
    });

    act(() => latest!.insertText('summarise this'));
    act(() => latest!.submitText());

    expect(onSubmit).toHaveBeenCalledWith(
      'summarise this',
      undefined,
      [
        {
          name: 'line line line line line….txt',
          media_type: 'text/plain',
          text,
          size: text.length,
        },
      ],
      expect.any(Function),
      {
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
      },
    );
  });

  // 【補足】フォローアップ提案（AI が次に打ちそうな文の候補）が表示中でも、本文が空で添付がある送信は
  // 提案文ではなく添付だけを送る（本文 ''）。提案の受理は「本文も添付も空」のときに限る。
  it('submits the folded paste rather than a visible follow-up suggestion', async () => {
    const { onSubmit } = await mount({
      followupState: {
        isVisible: true,
        shownAt: Date.now(),
        suggestion: 'inspect the orders table and summarize',
      },
    });
    const text = 'line\n'.repeat(200);
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files: [],
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
        types: ['text/plain'],
        getData: () => text,
      },
    });
    act(() => {
      container!.querySelector('.cm-content')!.dispatchEvent(event);
    });

    act(() => latest!.submitText());

    expect(onSubmit).toHaveBeenCalledWith(
      '',
      undefined,
      [
        {
          name: 'line line line line line….txt',
          media_type: 'text/plain',
          text,
          size: text.length,
        },
      ],
      expect.any(Function),
      {
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
      },
    );
  });

  // 【補足】入力面上の別コントロール（テスト用 input）宛ての長文貼り付けには一切干渉しない。
  it('leaves a paste aimed at another control on the surface alone', async () => {
    await mount();
    const text = 'line\n'.repeat(250);
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files: [],
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
        types: ['text/plain'],
        getData: () => text,
      },
    });

    act(() => {
      container!
        .querySelector('[data-testid="composer-surface-input"]')!
        .dispatchEvent(event);
    });

    expect.soft(event.defaultPrevented).toBe(false);
    expect.soft(latest!.pastedFiles).toEqual([]);
    expect.soft(latest!.getText()).toBe('');
  });

  // 【補足】Managed（マネージド）画面のコンポーザーでは shellModeEnabled=false のため、"!"（シェルモード）や
  // "?"（ヘルプ等の特殊入力）を打っても特別扱いせず文字として入力される。CodeMirror の inputHandler
  // ファセットに登録されたハンドラーを直接呼び、どれも処理を横取りしない（false を返す）ことを確認する。
  it('keeps "!" and "?" typed into a focused Managed composer literal', async () => {
    await mount({
      shellModeEnabled: false,
      composerScopeKey: 'managed:tenant:actor:session',
      disableLegacyHistoryFallback: true,
    });
    const view = EditorView.findFromDOM(
      document.querySelector<HTMLElement>('.cm-content')!,
    )!;
    for (const key of ['!', '?']) {
      const handled = view.state
        .facet(EditorView.inputHandler)
        .some((handler) =>
          handler(view, 0, 0, key, () =>
            view.state.update({ changes: { from: 0, insert: key } }),
          ),
        );
      expect({ key, handled }).toEqual({ key, handled: false });
      expect(latest!.shellMode).toBe(false);
    }
  });

  // 【補足】Managed ではシェルモードへの切替 API を呼んでも無効のまま。フォーカスが外れた状態で
  // document に "!" を打つ「どこでも入力（type-anywhere）」もエディタに文字として入るだけ。
  it('keeps Managed bang input literal and cannot enter the global Shell history mode', async () => {
    await mount({
      shellModeEnabled: false,
      composerScopeKey: 'managed:tenant:actor:session',
      disableLegacyHistoryFallback: true,
    });
    act(() => latest!.toggleShellMode());
    expect(latest!.shellMode).toBe(false);
    act(() => latest!.setShellMode(true));
    expect(latest!.shellMode).toBe(false);
    const event = new KeyboardEvent('keydown', {
      key: '!',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      (document.activeElement as HTMLElement)?.blur();
      document.body.dispatchEvent(event);
    });
    expect(latest!.shellMode).toBe(false);
    expect(latest!.getText()).toBe('!');
  });

  // 【補足】「どこでも入力（type-anywhere）」: フォーカスがエディタ外にあっても、文字キーを押したら
  // エディタに入力を届ける機能。ここでは data-web-shell-focus-region 付きの待避用要素に
  // フォーカスがある場合に、それが入力欄を包んでいれば横取りしてよいことを検証する。
  it('captures type-anywhere keystrokes when focus parks on a marked focus region', async () => {
    await mount();
    // The managed page wrapper is a non-interactive tabindex=-1 parking spot
    // for discard/task-panel focus, and it wraps the composer; typing there
    // must still reach the editor.
    // Managed 画面のラッパー要素は、破棄操作やタスクパネル用のフォーカス待避場所（tabindex=-1 の
    // 非インタラクティブ要素）で、コンポーザーを包んでいる。そこで打った文字もエディタに届かなければならない。
    const region = document.createElement('div');
    region.tabIndex = -1;
    region.setAttribute('data-web-shell-focus-region', '');
    region.appendChild(container!);
    document.body.appendChild(region);
    try {
      act(() => region.focus());
      expect(document.activeElement).toBe(region);
      const event = new KeyboardEvent('keydown', {
        key: 'a',
        bubbles: true,
        cancelable: true,
      });
      act(() => region.dispatchEvent(event));
      expect(latest!.getText()).toBe('a');
    } finally {
      region.remove();
    }
  });

  // 【補足】上と同じ状況を Shadow DOM 内で再現する。
  it('captures type-anywhere keystrokes when a shadow mount parks focus on a focus region', async () => {
    await mount();
    // A shadow-root mount retargets document.activeElement and event.target to
    // the host, so the parked wrapper has to be read from the container root.
    // Shadow Root 内にマウントすると document.activeElement と event.target がホスト要素に付け替えられる
    // （retarget）。そのため待避中のラッパーは、コンテナ側のルート（Shadow Root）から読み取る必要がある。
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    document.body.appendChild(host);
    const region = document.createElement('div');
    region.tabIndex = -1;
    region.setAttribute('data-web-shell-focus-region', '');
    region.appendChild(container!);
    shadow.appendChild(region);
    try {
      act(() => region.focus());
      expect(document.activeElement).toBe(host);
      const event = new KeyboardEvent('keydown', {
        key: 'a',
        bubbles: true,
        composed: true,
        cancelable: true,
      });
      act(() => region.dispatchEvent(event));
      expect(latest!.getText()).toBe('a');
    } finally {
      host.remove();
    }
  });

  // 【補足】同じ Shadow Root 内に 2 つの Managed シェルがある場合、フォーカスが他方のラッパーにあれば
  // こちらの入力欄はキー入力を横取りしない。
  it('leaves keystrokes to the shell that owns the parked focus region', async () => {
    await mount();
    // Two managed shells can share one shadow root and park focus on sibling
    // wrappers; only the shell whose wrapper contains this composer may take
    // the keystroke, otherwise it lands in the wrong conversation.
    // 2 つの Managed シェルが 1 つの Shadow Root を共有し、兄弟のラッパーにフォーカスを待避させることがある。
    // キー入力を受け取ってよいのは、そのラッパーがこのコンポーザーを含むシェルだけ。そうしないと
    // 文字が別の会話に入ってしまう。
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    document.body.appendChild(host);
    const ownRegion = document.createElement('div');
    ownRegion.tabIndex = -1;
    ownRegion.setAttribute('data-web-shell-focus-region', '');
    ownRegion.appendChild(container!);
    const foreignRegion = document.createElement('div');
    foreignRegion.tabIndex = -1;
    foreignRegion.setAttribute('data-web-shell-focus-region', '');
    shadow.appendChild(foreignRegion);
    shadow.appendChild(ownRegion);
    try {
      act(() => foreignRegion.focus());
      expect(shadow.activeElement).toBe(foreignRegion);
      const event = new KeyboardEvent('keydown', {
        key: 'a',
        bubbles: true,
        composed: true,
        cancelable: true,
      });
      act(() => foreignRegion.dispatchEvent(event));
      expect(latest!.getText()).toBe('');
    } finally {
      host.remove();
    }
  });

  // 【補足】目印（data-web-shell-focus-region）の無いフォーカス可能要素にフォーカスがあるときは横取りしない。
  it('leaves keystrokes alone when focus parks on an unmarked focusable element', async () => {
    await mount();
    const outside = document.createElement('div');
    outside.tabIndex = -1;
    document.body.appendChild(outside);
    try {
      act(() => outside.focus());
      expect(document.activeElement).toBe(outside);
      const event = new KeyboardEvent('keydown', {
        key: 'a',
        bubbles: true,
        cancelable: true,
      });
      act(() => outside.dispatchEvent(event));
      expect(latest!.getText()).toBe('');
    } finally {
      outside.remove();
    }
  });

  // 【補足】シェルモードでは長文でも折りたたまず、コマンド本文としてエディタに入れる。
  it('leaves a long paste inline in shell mode', async () => {
    await mount();
    act(() => latest!.toggleShellMode());
    expect.soft(latest!.shellMode).toBe(true);
    const text = 'line\n'.repeat(250);
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files: [],
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
        types: ['text/plain'],
        getData: () => text,
      },
    });

    act(() => {
      container!.querySelector('.cm-content')!.dispatchEvent(event);
    });

    // CodeMirror preventDefaults its own pastes, so the behaviour is the
    // oracle here: the command text stays in the editor and no card appears.
    // CodeMirror は自分で処理した貼り付けを preventDefault するため、defaultPrevented では判定できない。
    // ここでは結果の振る舞い（コマンド文字列がエディタに残り、カードが出ない）を判定基準にしている。
    expect.soft(latest!.pastedFiles).toEqual([]);
    expect(latest!.getText()).toBe(text);
  });

  // 【補足】無効化されたコンポーザーでは長文の折りたたみをしない。
  it('leaves a long paste inline in a disabled composer', async () => {
    await mount({ disabled: true });
    const text = 'line\n'.repeat(250);
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files: [],
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
        types: ['text/plain'],
        getData: () => text,
      },
    });

    act(() => {
      container!.querySelector('.cm-content')!.dispatchEvent(event);
    });

    // A disabled composer has no prompt to attach to, so nothing is folded.
    // 無効化されたコンポーザーには添付先となるプロンプトが無いので、何も折りたたまない。
    expect(latest!.pastedFiles).toEqual([]);
  });

  // 【補足】同じ内容を 2 回貼ると同じ名前になるので、2 つ目に " (1)" を付けて重複を避ける。
  it('deduplicates the name of a second folded paste', async () => {
    await mount();
    const paste = (text: string) => {
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', {
        value: {
          files: [],
          items: [
            { kind: 'string', type: 'text/plain', getAsFile: () => null },
          ],
          types: ['text/plain'],
          getData: () => text,
        },
      });
      act(() => {
        container!.querySelector('.cm-content')!.dispatchEvent(event);
      });
    };

    // Two pastes of the same content share a title, so the second one still
    // needs a name of its own.
    // 同じ内容の貼り付けは同じタイトルになるため、2 つ目にも固有の名前が必要。
    paste('line\n'.repeat(200));
    paste('line\n'.repeat(200));

    expect(latest!.pastedFiles.map((file) => file.name)).toEqual([
      'line line line line line….txt',
      'line line line line line… (1).txt',
    ]);
  });

  // 【補足】カードを展開（expandPastedText）すると本文に戻り、その操作は undo 1 回で丸ごと取り消せる
  // （カードも消えた状態のまま、本文が展開前に戻る）。
  it('moves a folded paste into the editor and undoes it in one step', async () => {
    await mount();
    act(() => latest!.insertText('prefix'));
    const text = 'line\n'.repeat(200);
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files: [],
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
        types: ['text/plain'],
        getData: () => text,
      },
    });

    act(() => {
      container!.querySelector('.cm-content')!.dispatchEvent(event);
    });

    act(() => latest!.expandPastedText(0));

    expect.soft(latest!.getText()).toBe('prefix' + text);
    expect.soft(latest!.pastedFiles).toEqual([]);

    act(() => {
      undo(latest!.viewRef.current!);
    });

    expect(latest!.getText()).toBe('prefix');
  });

  // 【補足】ingestFiles はドロップ時の「添付として扱う」選択の後などに呼ばれる取り込み API。
  // 画像は pastedImages（base64 化）、テキストファイルは pastedFiles（File 実体を data に保持）へ振り分けられる。
  it('ingests copied file references after a drop intent choice', async () => {
    await mount();
    const files = [
      new File(['png'], 'photo.png', { type: 'image/png' }),
      new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    ];

    await act(async () => {
      expect(latest!.ingestFiles(files)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(latest!.pastedImages).toMatchObject([{ media_type: 'image/png' }]);
    expect(latest!.pastedFiles).toMatchObject([
      { name: 'notes.txt', data: files[1] },
    ]);
  });

  // 【補足】添付を保持した状態で添付機能が使えなくなったら、保持していた添付を破棄して警告通知する。
  it('drops held attachments with a notice when attachments become unavailable', async () => {
    const onImageIngestionNotice = vi.fn();
    const mounted = await mount({ onImageIngestionNotice });
    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });

    await act(async () => {
      expect(latest!.ingestFiles([file])).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(latest!.pastedFiles).toHaveLength(1);

    mounted.setAttachmentsEnabled(false);

    expect(latest!.pastedImages).toEqual([]);
    expect(latest!.pastedFiles).toEqual([]);
    expect(onImageIngestionNotice).toHaveBeenCalledWith(
      'warning',
      expect.any(String),
    );
  });

  // 【補足】添付不可の間の取り込み要求は受け付ける（true を返す）が、実際には何も追加せず警告通知する。
  it('rejects new attachment ingestion while attachments are unavailable', async () => {
    const onImageIngestionNotice = vi.fn();
    await mount({ attachmentsEnabled: false, onImageIngestionNotice });
    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });

    await act(async () => {
      expect(latest!.ingestFiles([file])).toBe(true);
      await Promise.resolve();
    });

    expect(latest!.pastedImages).toEqual([]);
    expect(latest!.pastedFiles).toEqual([]);
    expect(onImageIngestionNotice).toHaveBeenCalledWith(
      'warning',
      expect.any(String),
    );
  });

  // 【補足】ここから下書き添付の永続化テスト。添付は大きいので localStorage ではなく IndexedDB の
  // "attachments" ストアに、下書きキー（セッション/新規タスク）ごとに保存される。
  // createFakeIndexedDB（../test/fake-indexeddb）は jsdom に無い IndexedDB の簡易実装で、
  // vi.stubGlobal でグローバルの indexedDB を差し替え、fake.stores から中身を直接検証する。
  // このテスト: セッション切替で添付は画面から消え（B 用のキーは作られない）、A に戻ると復元される。
  it('keeps draft images and pasted files across a session switch', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    const mounted = await mount({ sessionId: 'session-a' });
    const files = [
      new File(['png'], 'photo.png', { type: 'image/png' }),
      new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    ];

    await act(async () => {
      expect(latest!.ingestFiles(files)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const stagedImages = [...latest!.pastedImages];
    const stagedFiles = [...latest!.pastedFiles];
    expect(stagedImages).toHaveLength(1);
    expect(stagedFiles).toHaveLength(1);
    await flushDraftAttachments();

    mounted.switchSession('session-b', undefined);
    await flushDraftAttachments();
    expect.soft(latest!.pastedImages).toEqual([]);
    expect.soft(latest!.pastedFiles).toEqual([]);
    expect(
      fake.stores.get('attachments')?.has(getSessionDraftKey('session-b')),
    ).toBe(false);

    mounted.switchSession('session-a', undefined);
    await flushDraftAttachments();

    expect(latest!.pastedImages).toEqual(stagedImages);
    expect(latest!.pastedFiles).toEqual(stagedFiles);
  });

  // 【補足】アンマウント→再マウント（ページ内のコンポーネント作り直し）後も添付が IndexedDB から復元される。
  it('restores draft attachments after the composer remounts', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    await mount({ sessionId: 'session-a' });
    await act(async () => {
      expect(
        latest!.ingestFiles([
          new File(['png'], 'photo.png', { type: 'image/png' }),
        ]),
      ).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await flushDraftAttachments();
    const staged = [...latest!.pastedImages];
    expect(staged).toHaveLength(1);

    act(() => root?.unmount());
    container?.remove();

    await mount({ sessionId: 'session-a' });
    await flushDraftAttachments();

    expect(latest!.pastedImages).toEqual(staged);
  });

  // 【補足】送信したら保存済みの添付アーカイブを削除する。
  it('drops the stored attachments once the prompt is sent', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    const onSubmit = vi.fn();
    await mount({ sessionId: 'session-a', onSubmit });
    act(() => latest!.insertText('hello'));
    await act(async () => {
      expect(
        latest!.ingestFiles([
          new File(['png'], 'photo.png', { type: 'image/png' }),
        ]),
      ).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await flushDraftAttachments();
    const stored = fake.stores.get('attachments')!;
    expect(stored.has(SESSION_A_DRAFT_KEY)).toBe(true);

    act(() => latest!.submitText());
    await flushDraftAttachments();

    expect(onSubmit).toHaveBeenCalled();
    expect(stored.has(SESSION_A_DRAFT_KEY)).toBe(false);
  });

  // 【補足】ホスト側の handle.clear() で入力を消したら保存済み添付も削除する。
  it('drops the stored attachments when the composer is cleared', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    await mount({ sessionId: 'session-a' });
    await act(async () => {
      expect(
        latest!.ingestFiles([
          new File(['png'], 'photo.png', { type: 'image/png' }),
        ]),
      ).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await flushDraftAttachments();
    const stored = fake.stores.get('attachments')!;
    expect(stored.has(SESSION_A_DRAFT_KEY)).toBe(true);

    act(() => latest!.handle.clear());
    await flushDraftAttachments();

    expect(stored.has(SESSION_A_DRAFT_KEY)).toBe(false);
  });

  // 【補足】再マウント直後に添付機能がまだ無効（デーモンの機能通知待ち）でも、一度も読んでいない
  // アーカイブを削除しないこと。有効になった時点で復元される。
  it('keeps the archive when attachments are unavailable on the first frame', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    await mount({ sessionId: 'session-a' });
    await act(async () => {
      expect(
        latest!.ingestFiles([
          new File(['png'], 'photo.png', { type: 'image/png' }),
        ]),
      ).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await flushDraftAttachments();
    expect(fake.stores.get('attachments')?.has(SESSION_A_DRAFT_KEY)).toBe(true);

    act(() => root?.unmount());
    container?.remove();

    // The daemon has not advertised `session_attachments` yet: the composer
    // must not delete a draft it has never read.
    // デーモン（バックエンドプロセス）がまだ `session_attachments` 機能を通知していない状態。
    // コンポーザーは、まだ読み込んでもいない下書きを削除してはならない。
    const remounted = await mount({
      sessionId: 'session-a',
      attachmentsEnabled: false,
    });
    await flushDraftAttachments();
    expect(fake.stores.get('attachments')?.has(SESSION_A_DRAFT_KEY)).toBe(true);
    expect(latest!.pastedImages).toEqual([]);

    remounted.setAttachmentsEnabled(true);
    await flushDraftAttachments();
    expect(latest!.pastedImages).toHaveLength(1);
  });

  // 【補足】チップを 1 つずつ削除すると保存内容も追従し、最後の 1 つを消したらキー自体が消える。
  it('drops stored attachments as chips are removed', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    await mount({ sessionId: 'session-a' });
    await act(async () => {
      expect(
        latest!.ingestFiles([
          new File(['a'], 'a.png', { type: 'image/png' }),
          new File(['b'], 'b.png', { type: 'image/png' }),
        ]),
      ).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await flushDraftAttachments();
    const stored = fake.stores.get('attachments')!;
    expect(
      (stored.get(SESSION_A_DRAFT_KEY) as { images: unknown[] }).images,
    ).toHaveLength(2);

    act(() => latest!.removeImage(0));
    await flushDraftAttachments();
    expect(
      (stored.get(SESSION_A_DRAFT_KEY) as { images: unknown[] }).images,
    ).toHaveLength(1);

    act(() => latest!.removeImage(0));
    await flushDraftAttachments();
    expect(stored.has(SESSION_A_DRAFT_KEY)).toBe(false);
  });

  // 【補足】新規タスク下書き（ワークスペースキー）にあった添付を、送信でセッションが割り当てられた
  // 時点でセッションキーへ移すこと。
  // 1. ワークスペース /work/b で画像を取り込む → pending-task キーに保存
  // 2. 送信するが onSubmit は false（未受理）→ 添付は入力欄に残る
  // 3. onSubmit の第 5 引数 retainDraftDuringSessionCreation でセッション作成を模擬し、
  //    onSessionAllocated で新セッション ID を通知してセッション切替
  // 4. 添付がセッションキーへ移り、pending-task キーからは消えている
  it('moves draft attachments onto the session key when the draft materializes', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    const onSubmit = vi.fn(() => false);
    const mounted = await mount({ onSubmit, atWorkspaceCwd: '/work/b' });
    await act(async () => {
      expect(
        latest!.ingestFiles([
          new File(['png'], 'photo.png', { type: 'image/png' }),
        ]),
      ).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await flushDraftAttachments();
    const pendingKey = getPendingTaskDraftKey('/work/b');
    expect(fake.stores.get('attachments')?.has(pendingKey)).toBe(true);

    act(() => {
      latest!.setText('original');
      latest!.submitText();
    });
    // A rejected submit keeps the staged attachments as the live draft.
    // 送信が拒否（未受理）された場合、取り込み済みの添付は現在の下書きとして残る。
    expect(latest!.pastedImages).toHaveLength(1);
    const call = onSubmit.mock.calls[0] as unknown as [
      string,
      unknown,
      unknown,
      () => void,
      import('./useComposerCore').ComposerSubmitMetadata,
    ];
    await call[4].retainDraftDuringSessionCreation!(
      async (onSessionAllocated) => {
        onSessionAllocated('created-session');
        mounted.switchSession('created-session', '/work/b');
        await act(async () => {});
      },
    );
    await flushDraftAttachments();

    expect(
      fake.stores
        .get('attachments')
        ?.has(getSessionDraftKey('created-session')),
    ).toBe(true);
    expect(fake.stores.get('attachments')?.has(pendingKey)).toBe(false);
  });

  // 【補足】IndexedDB の読み出しが終わる前にセッションを離れた場合の競合テスト。
  // deferGets: true で読み出しを保留させ、releaseLoads() で後から完了させる。
  it('does not leak or delete an archive while its restore is still reading', async () => {
    const fake = createFakeIndexedDB({ deferGets: true });
    vi.stubGlobal('indexedDB', fake.factory);
    const keyA = getSessionDraftKey('session-a');
    const stored = {
      images: [{ data: 'c3RvcmVk', media_type: 'image/png' }],
      files: [],
    };
    // Pre-create the store so the schema's upgrade does not replace the seed.
    // スキーマのアップグレード処理で初期データが置き換えられないよう、先にストアを作っておく。
    fake.db.createObjectStore('attachments');
    fake.db.seed('attachments', keyA, stored);

    const mounted = await mount({ sessionId: 'session-a' });
    // A's read is held, so the composer is still empty when we leave for B.
    // A の読み出しは保留中なので、B へ移る時点でコンポーザーはまだ空のまま。
    mounted.switchSession('session-b', undefined);
    await flushDraftAttachments();

    fake.releaseLoads();
    await flushDraftAttachments();

    // A's late read must not land in B, and the empty outgoing snapshot must
    // not have deleted A's archive.
    // 遅れて届いた A の読み出し結果が B に入ってはならず、また A を離れるときの「空の」スナップショット
    // 保存で A のアーカイブを消してしまってもいけない。
    expect(latest!.pastedImages).toEqual([]);
    expect(fake.stores.get('attachments')?.get(keyA)).toEqual(stored);
  });

  // 【補足】Backspace で最後の添付チップを消した場合も保存済み添付を削除する。
  it('drops the stored attachments when Backspace removes the last chip', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    await mount({ sessionId: 'session-a' });
    await act(async () => {
      expect(
        latest!.ingestFiles([
          new File(['png'], 'photo.png', { type: 'image/png' }),
        ]),
      ).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await flushDraftAttachments();
    const stored = fake.stores.get('attachments')!;
    expect(stored.has(SESSION_A_DRAFT_KEY)).toBe(true);

    act(() => {
      container!.querySelector('.cm-content')!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Backspace',
          code: 'Backspace',
          bubbles: true,
        }),
      );
    });
    await flushDraftAttachments();

    expect(stored.has(SESSION_A_DRAFT_KEY)).toBe(false);
  });

  // 【補足】画像を入力面にドロップすると、フックがイベントを横取りし（preventDefault）、
  // 読み込み中（pendingImageBatchCount=1）は送信をブロックする。読み込み完了後は本文が空でも
  // 画像だけで送信でき、onSubmit の第 2 引数に画像が入る。
  it('claims image drops, blocks submit while reading, and submits image-only', async () => {
    const onSubmit = vi.fn();
    await mount({ onSubmit });
    const file = new File(['png'], 'photo.png', { type: 'image/png' });
    const event = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', {
      value: { files: [file], items: [], types: ['Files'], dropEffect: 'none' },
    });

    act(() => {
      container!
        .querySelector('[data-web-shell-composer-surface]')!
        .dispatchEvent(event);
      latest!.submitText();
    });
    expect(event.defaultPrevented).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(latest!.pendingImageBatchCount).toBe(1);

    await waitForImageIngestion();
    expect(latest!.pendingImageBatchCount).toBe(0);
    expect(latest!.pastedImages).toMatchObject([{ media_type: 'image/png' }]);

    act(() => latest!.submitText());
    expect(onSubmit).toHaveBeenCalledWith(
      '',
      [expect.objectContaining({ media_type: 'image/png' })],
      undefined,
      expect.any(Function),
      {
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
      },
    );
  });

  // 【補足】テキストファイルのドロップ: ファイル名を安全化（sanitize）し、同名は "my app (1).log" のように
  // 重複回避して pastedFiles に入れ、送信時に第 3 引数として渡す。type が空のファイルも受け付ける。
  it('ingests dropped text files, sanitizes names, and submits them', async () => {
    const onSubmit = vi.fn();
    await mount({ onSubmit });
    const drop = (files: File[]) => {
      const event = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', {
        value: { files, items: [], types: ['Files'], dropEffect: 'none' },
      });
      container!
        .querySelector('[data-web-shell-composer-surface]')!
        .dispatchEvent(event);
    };

    act(() => {
      drop([
        new File(['line1\nline2'], 'my app.log', { type: 'text/plain' }),
        new File(['second'], 'my app.log', { type: '' }),
      ]);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(latest!.pastedFiles).toMatchObject([
      { name: 'my app.log', data: expect.any(File) },
      { name: 'my app (1).log', data: expect.any(File) },
    ]);
    expect(latest!.hasAttachments).toBe(true);

    act(() => latest!.submitText());
    expect(onSubmit).toHaveBeenCalledWith(
      '',
      undefined,
      [
        expect.objectContaining({ name: 'my app.log' }),
        expect.objectContaining({ name: 'my app (1).log' }),
      ],
      expect.any(Function),
      {
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
      },
    );
  });

  // 【補足】チップのインデックス指定（removeFile(0)）で該当ファイルだけ削除される。
  it('removes a pasted file via its chip index', async () => {
    await mount();
    const drop = (files: File[]) => {
      const event = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', {
        value: { files, items: [], types: ['Files'], dropEffect: 'none' },
      });
      container!
        .querySelector('[data-web-shell-composer-surface]')!
        .dispatchEvent(event);
    };

    act(() => {
      drop([
        new File(['one'], 'one.log', { type: 'text/plain' }),
        new File(['two'], 'two.log', { type: 'text/plain' }),
      ]);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(latest!.pastedFiles).toHaveLength(2);

    act(() => latest!.removeFile(0));
    expect(latest!.pastedFiles).toMatchObject([{ name: 'two.log' }]);
  });

  // 【補足】ホストからファイルを復元（handle.restoreFiles）するときも、名前の重複回避が適用される。
  it('restores files with sanitized deduped names', async () => {
    await mount();
    act(() => {
      latest!.handle.restoreFiles([
        { name: 'app.log', media_type: 'text/plain', text: 'a' },
        { name: 'app.log', media_type: 'text/plain', text: 'b' },
      ]);
    });

    expect(latest!.pastedFiles).toMatchObject([
      { name: 'app.log', text: 'a' },
      { name: 'app (1).log', text: 'b' },
    ]);
  });

  // 【補足】ドラッグ中のハイライト（imageDragActive）の制御:
  // 1. エディタ上で dragenter → ハイライト ON
  // 2. 子要素間の移動で発生する dragleave（relatedTarget が入力面内）では OFF にしない。
  //    dragover では dropEffect を 'copy' にしてドロップ可能を示す
  // 3. window の dragend（ドラッグ終了・キャンセル）で全体的に OFF に戻す
  it('keeps drag feedback across composer children and clears it globally', async () => {
    await mount();
    const surface = container!.querySelector(
      '[data-web-shell-composer-surface]',
    )!;
    const editor = container!.querySelector('.cm-content')!;
    const dataTransfer = {
      files: [],
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => null }],
      types: ['Files'],
      dropEffect: 'none',
    };
    const dispatchDrag = (
      target: Element,
      type: 'dragenter' | 'dragleave' | 'dragover',
      relatedTarget: EventTarget | null = null,
    ) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, {
        dataTransfer: { value: dataTransfer },
        relatedTarget: { value: relatedTarget },
      });
      target.dispatchEvent(event);
      return event;
    };

    act(() => {
      dispatchDrag(editor, 'dragenter');
    });
    expect(latest!.imageDragActive).toBe(true);

    act(() => {
      dispatchDrag(editor, 'dragleave', surface);
      dispatchDrag(editor, 'dragover');
    });
    expect(latest!.imageDragActive).toBe(true);
    expect(dataTransfer.dropEffect).toBe('copy');

    act(() => {
      window.dispatchEvent(new Event('dragend'));
    });
    expect(latest!.imageDragActive).toBe(false);
  });

  // 【補足】fileDragEnabled=false のホストでは、ドラッグ＆ドロップを完全に無効化する。
  // ただしドロップ自体は preventDefault してブラウザがファイルを開いて画面遷移するのを防ぐ。
  it('fileDragEnabled={false} leaves file drag-and-drop inert', async () => {
    await mount({ fileDragEnabled: false });
    const surface = container!.querySelector(
      '[data-web-shell-composer-surface]',
    )!;
    const editor = container!.querySelector('.cm-content')!;
    const dataTransfer = {
      files: [],
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => null }],
      types: ['Files'],
      dropEffect: 'none',
    };
    const dispatchDrag = (target: Element, type: string) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
      target.dispatchEvent(event);
      return event;
    };

    act(() => {
      dispatchDrag(editor, 'dragenter');
      dispatchDrag(editor, 'dragover');
    });
    // No drag highlight, no drop-target feedback.
    // ドラッグ中のハイライトも、ドロップ先としてのフィードバック（dropEffect）も出さない。
    expect(latest!.imageDragActive).toBe(false);
    expect(dataTransfer.dropEffect).toBe('none');

    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', {
      value: {
        files: [new File(['png'], 'photo.png', { type: 'image/png' })],
        items: [],
        types: ['Files'],
        dropEffect: 'none',
      },
    });
    act(() => {
      surface.dispatchEvent(drop);
    });
    await waitForImageIngestion();
    // Nothing is ingested on the inline lane, and the drop itself is
    // cancelled so the browser cannot navigate to the dropped file.
    // インラインの取り込み経路では何も取り込まない。ただしドロップ自体はキャンセルし、
    // ブラウザがドロップされたファイルへ遷移（ファイルを開く）できないようにする。
    expect(drop.defaultPrevented).toBe(true);
    expect(latest!.pastedImages).toEqual([]);
    expect(latest!.pastedFiles).toEqual([]);
  });

  // 【補足】複数回のドロップ（バッチ）:
  // - バッチの順序どおりに画像が並ぶ（1 回目の BMP → 2 回目の PNG）
  // - image/x-bmp のような非標準 MIME は image/bmp に正規化する
  // - 8MB 超の非画像ファイルなど拒否されたものは、警告通知 1 回にまとめて報告する
  it('keeps batch order, normalizes BMP, and aggregates rejected drops', async () => {
    const onImageIngestionNotice = vi.fn();
    await mount({ onImageIngestionNotice });
    const first = new File(['first'], 'first.bmp', { type: 'image/x-bmp' });
    const tooLarge = new File(['zip'], 'archive.zip', {
      type: 'application/zip',
    });
    Object.defineProperty(tooLarge, 'size', { value: 8 * 1024 * 1024 + 1 });
    const second = new File(['second'], 'second.png', { type: 'image/png' });
    const drop = (files: File[]) => {
      const event = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', {
        value: { files, items: [], types: ['Files'], dropEffect: 'none' },
      });
      container!
        .querySelector('[data-web-shell-composer-surface]')!
        .dispatchEvent(event);
    };

    act(() => {
      drop([first, tooLarge]);
      drop([second]);
    });
    await waitForImageIngestion();

    expect(latest!.pastedImages.map((image) => image.media_type)).toEqual([
      'image/bmp',
      'image/png',
    ]);
    expect(onImageIngestionNotice).toHaveBeenCalledTimes(1);
    expect(onImageIngestionNotice).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('1'),
    );
  });

  // 【補足】ホストの通知コールバックが例外を投げても、後続のバッチ（画像の取り込み）は止まらない。
  // console.error をモックして、エラーログでテスト出力が汚れないようにしている。
  it('continues later image batches when the notice consumer throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const onImageIngestionNotice = vi.fn(() => {
      throw new Error('host notice failed');
    });
    await mount({ onImageIngestionNotice });
    const drop = (files: File[]) => {
      const event = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', {
        value: { files, items: [], types: ['Files'], dropEffect: 'none' },
      });
      container!
        .querySelector('[data-web-shell-composer-surface]')!
        .dispatchEvent(event);
    };

    act(() => {
      const tooLarge = new File(['zip'], 'archive.zip', {
        type: 'application/zip',
      });
      Object.defineProperty(tooLarge, 'size', {
        value: 8 * 1024 * 1024 + 1,
      });
      drop([tooLarge]);
      drop([new File(['png'], 'photo.png', { type: 'image/png' })]);
    });
    await waitForImageIngestion();

    expect(onImageIngestionNotice).toHaveBeenCalledOnce();
    expect(latest!.pastedImages).toMatchObject([{ media_type: 'image/png' }]);
    expect(latest!.pendingImageBatchCount).toBe(0);
  });

  // 【補足】読み込み途中でセッション（コンポーザーの持ち主）が変わったら、進行中の FileReader を
  // abort し、結果を新しいセッションに混入させない。DeferredFileReader は読み込みを永遠に完了しない
  // 偽の FileReader（vi.stubGlobal で差し替え）で、abort が呼ばれたかを検証するためのもの。
  it('aborts and isolates readers when the composer owner changes', async () => {
    class DeferredFileReader {
      static instances: DeferredFileReader[] = [];
      result: string | ArrayBuffer | null = null;
      onload: ((event: ProgressEvent<FileReader>) => void) | null = null;
      onerror: ((event: ProgressEvent<FileReader>) => void) | null = null;
      onabort: ((event: ProgressEvent<FileReader>) => void) | null = null;
      abort = vi.fn(() => this.onabort?.({} as ProgressEvent<FileReader>));

      constructor() {
        DeferredFileReader.instances.push(this);
      }

      readAsDataURL() {}
    }
    vi.stubGlobal('FileReader', DeferredFileReader);
    const onImageIngestionNotice = vi.fn();
    const mounted = await mount({
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/a',
      onImageIngestionNotice,
    });
    const file = new File(['png'], 'photo.png', { type: 'image/png' });
    const event = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', {
      value: { files: [file], items: [], types: ['Files'], dropEffect: 'none' },
    });

    act(() => {
      container!
        .querySelector('[data-web-shell-composer-surface]')!
        .dispatchEvent(event);
    });
    await act(async () => Promise.resolve());
    expect(latest!.pendingImageBatchCount).toBe(1);
    expect(DeferredFileReader.instances).toHaveLength(1);

    mounted.switchSession('session-b', '/workspace/b');
    expect(DeferredFileReader.instances[0]!.abort).toHaveBeenCalledOnce();
    expect(latest!.pendingImageBatchCount).toBe(0);
    expect(latest!.pastedImages).toEqual([]);
    expect(onImageIngestionNotice).not.toHaveBeenCalled();
  });

  // 【補足】10 枚の画像は同時に最大 4 件ずつ読み込まれる（並行数の上限）。バッチをキャンセル
  // （handle.clear()）したら、待ち行列に残っていた 6 件は読み込みを開始しない。
  it('stops queued image reads once the batch is cancelled', async () => {
    class PendingFileReader {
      static calls = 0;
      result: string | ArrayBuffer | null = null;
      onload: ((event: ProgressEvent<FileReader>) => void) | null = null;
      onerror: ((event: ProgressEvent<FileReader>) => void) | null = null;
      onabort: ((event: ProgressEvent<FileReader>) => void) | null = null;
      abort = vi.fn(() => this.onabort?.({} as ProgressEvent<FileReader>));

      readAsDataURL() {
        PendingFileReader.calls += 1;
      }
    }
    vi.stubGlobal('FileReader', PendingFileReader);
    await mount();
    const files = Array.from(
      { length: 10 },
      (_, index) =>
        new File(['png'], `photo-${index}.png`, { type: 'image/png' }),
    );
    const event = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', {
      value: { files, items: [], types: ['Files'], dropEffect: 'none' },
    });

    act(() => {
      container!
        .querySelector('[data-web-shell-composer-surface]')!
        .dispatchEvent(event);
    });
    await act(async () => Promise.resolve());
    expect(latest!.pendingImageBatchCount).toBe(1);
    expect(PendingFileReader.calls).toBe(4);

    act(() => latest!.handle.clear());
    await act(async () => Promise.resolve());

    expect(PendingFileReader.calls).toBe(4);
    expect(latest!.pendingImageBatchCount).toBe(0);
    expect(latest!.pastedImages).toEqual([]);
  });

  // 【補足】上の対照実験: キャンセルしなければ 10 件すべて読み込まれる（上限 4 は並行数であって総数ではない）。
  it('still reads the whole batch when it is not cancelled', async () => {
    class CompletingFileReader {
      static calls = 0;
      result: string | ArrayBuffer | null = null;
      onload: ((event: ProgressEvent<FileReader>) => void) | null = null;
      onerror: ((event: ProgressEvent<FileReader>) => void) | null = null;
      onabort: ((event: ProgressEvent<FileReader>) => void) | null = null;
      abort = vi.fn(() => this.onabort?.({} as ProgressEvent<FileReader>));

      readAsDataURL() {
        CompletingFileReader.calls += 1;
        setTimeout(() => {
          this.result = 'data:image/png;base64,AAAA';
          this.onload?.({} as ProgressEvent<FileReader>);
        }, 0);
      }
    }
    vi.stubGlobal('FileReader', CompletingFileReader);
    await mount();
    const files = Array.from(
      { length: 10 },
      (_, index) =>
        new File(['png'], `photo-${index}.png`, { type: 'image/png' }),
    );

    await act(async () => {
      expect(latest!.ingestFiles(files)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(CompletingFileReader.calls).toBe(10);
    expect(latest!.pastedImages).toHaveLength(10);
    expect(latest!.pendingImageBatchCount).toBe(0);
  });
});

// 【補足】タグ（ファイル・テーブル等の参照チップ）の表示・復元・送信に関するテスト群。
// composerInput はホストから入力欄へ注入する初期値（テキスト・タグ・配置）。
describe('useComposerCore tags', () => {
  // 【補足】インライン配置ではファイルタグだけがクリック可能（role="button"）で、クリックすると
  // onFileTagClick にタグ情報と配置（composer）・読み取り専用でないことが渡される。テーブルタグは対象外。
  it('makes only inline file tags previewable with the file click handler', async () => {
    const onFileTagClick = vi.fn();
    await mount({
      composerInput: {
        tags: [
          { id: 'file:notes.txt', kind: 'file', value: 'notes.txt' },
          { id: 'table:orders', kind: 'table', value: 'orders' },
        ],
        tagPlacement: 'inline',
      },
      onFileTagClick,
    });

    const chips = document.body.querySelectorAll('span[role="button"]');
    expect(chips).toHaveLength(1);
    act(() => (chips[0] as HTMLElement).click());
    expect(onFileTagClick).toHaveBeenCalledWith(
      expect.objectContaining({
        tag: expect.objectContaining({ kind: 'file', value: 'notes.txt' }),
        placement: 'composer',
        readonly: false,
      }),
    );
  });

  // 【補足】ファイルタグのアイコン: 拡張子に応じたファイル形式アイコン（html）を使う。
  // ただし明示的な icon 指定や、ディレクトリ（fileKind: 'directory'）はそちらを優先し、
  // CSS 変数 --composer-tag-icon-url でマスク画像として表示する。
  it('uses file format icons while preserving explicit icons and directories', async () => {
    await mount({
      composerInput: {
        tags: [
          { id: 'html', kind: 'file', value: 'docs/page.html' },
          {
            id: 'custom',
            kind: 'file',
            value: 'other.html',
            icon: '/custom.svg',
          },
          {
            id: 'folder',
            kind: 'file',
            value: 'docs',
            metadata: { fileKind: 'directory' },
          },
        ],
        tagPlacement: 'inline',
      },
    });

    expect(
      document.body.querySelectorAll('[data-file-type-icon="html"]'),
    ).toHaveLength(1);
    expect(
      document.body.querySelectorAll('[style*="--composer-tag-icon-url"]'),
    ).toHaveLength(2);
    expect(latest!.viewRef.current!.state.doc.toString()).toContain(
      'docs/page.html',
    );
  });

  // 【補足】入力注釈（inputAnnotations）: 本文中のどの範囲（start〜end）がどの参照（ファイル等）かを示す
  // メタデータ。履歴やメッセージ編集から復元（restoreInputAnnotations）した注釈が、送信時に
  // onSubmit の第 5 引数へそのまま載ることを確認する。
  it('resubmits restored input annotations with the draft', async () => {
    const { onSubmit } = await mount();
    const inputAnnotations = [
      {
        type: 'reference' as const,
        start: 0,
        end: 8,
        text: '@file.ts',
        reference: { id: 'file:file.ts', kind: 'file', value: 'file.ts' },
      },
    ];

    act(() => {
      latest!.handle.setText('@file.ts\n\nfix it');
      latest!.handle.restoreInputAnnotations?.(inputAnnotations);
      latest!.submitText();
    });

    expect(onSubmit).toHaveBeenCalledWith(
      '@file.ts\n\nfix it',
      undefined,
      undefined,
      expect.any(Function),
      {
        inputAnnotations,
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
      },
    );
  });

  // 【補足】先に復元した注釈 "@a" の前に別のプロンプト（"@b new\n"）が挿入されても、"@a" の注釈は
  // 捨てずに位置をずらして（0-2 → 7-9）保持し、"@b" と一緒に送る。
  it('keeps earlier annotations when another restored prompt is prepended', async () => {
    const { onSubmit } = await mount();

    act(() => {
      latest!.handle.setText('@a old');
      latest!.handle.restoreInputAnnotations?.([
        {
          type: 'reference',
          start: 0,
          end: 2,
          text: '@a',
          reference: { id: 'file:a' },
        },
      ]);
      latest!.handle.setText('@b new\n@a old');
      latest!.handle.restoreInputAnnotations?.([
        {
          type: 'reference',
          start: 0,
          end: 2,
          text: '@b',
          reference: { id: 'file:b' },
        },
      ]);
      latest!.submitText();
    });

    expect(onSubmit).toHaveBeenCalledWith(
      '@b new\n@a old',
      undefined,
      undefined,
      expect.any(Function),
      {
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
        inputAnnotations: [
          expect.objectContaining({ start: 0, end: 2, text: '@b' }),
          expect.objectContaining({ start: 7, end: 9, text: '@a' }),
        ],
      },
    );
  });

  // 【補足】注釈範囲より前の編集（"please " の挿入）では、範囲を編集量だけずらして（0-8 → 7-15）保つ。
  it('maps restored annotations through edits before their range', async () => {
    const { onSubmit } = await mount();

    act(() => {
      latest!.handle.setText('@file.ts\n\nfix it');
      latest!.handle.restoreInputAnnotations?.([
        {
          type: 'reference',
          start: 0,
          end: 8,
          text: '@file.ts',
          reference: { id: 'file:file.ts', kind: 'file', value: 'file.ts' },
        },
      ]);
      latest!.viewRef.current!.dispatch({
        changes: { from: 0, insert: 'please ' },
      });
      latest!.submitText();
    });

    expect(onSubmit).toHaveBeenCalledWith(
      'please @file.ts\n\nfix it',
      undefined,
      undefined,
      expect.any(Function),
      {
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
        inputAnnotations: [
          expect.objectContaining({
            start: 7,
            end: 15,
            text: '@file.ts',
          }),
        ],
      },
    );
  });

  // 【補足】注釈範囲の内部が編集された（"@file.ts" → "@Xile.ts"）ら、その注釈は無効として送信しない。
  it('drops a restored annotation when its range is edited', async () => {
    const { onSubmit } = await mount();

    act(() => {
      latest!.handle.setText('@file.ts\n\nfix it');
      latest!.handle.restoreInputAnnotations?.([
        {
          type: 'reference',
          start: 0,
          end: 8,
          text: '@file.ts',
          reference: { id: 'file:file.ts', kind: 'file', value: 'file.ts' },
        },
      ]);
      latest!.viewRef.current!.dispatch({
        changes: { from: 1, to: 2, insert: 'X' },
      });
      latest!.submitText();
    });

    expect(onSubmit).toHaveBeenCalledWith(
      '@Xile.ts\n\nfix it',
      undefined,
      undefined,
      expect.any(Function),
      {
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
      },
    );
  });

  // 【補足】タグ更新で再描画されても、ホスト向け API オブジェクト（handle）の参照は同一のまま
  // （React の useMemo 等で安定化。ホストが依存配列に入れても無駄な再実行が起きない）。
  it('keeps the composer API stable across tag updates', async () => {
    await mount();
    const api = latest!.handle;

    act(() => {
      api.addTags([{ id: 'orders', value: 'orders' }]);
    });

    expect(latest!.handle).toBe(api);
  });

  // 【補足】存在しないタグの削除は何もしない: 再描画も CodeMirror への dispatch も起こさない。
  it('does not rerender when removing a missing tag', async () => {
    await mount();
    const render = latest;
    const dispatch = vi.spyOn(latest!.viewRef.current!, 'dispatch');

    act(() => {
      latest!.handle.removeTag('missing');
    });

    expect(latest).toBe(render);
    expect(dispatch).not.toHaveBeenCalled();
  });

  // 【補足】ホスト提供のタグ描画関数（renderComposerTag）が例外を投げても、警告ログを出して
  // 既定の表示（値 "orders"）にフォールバックし、入力欄全体を壊さない。
  it('falls back when inline custom tag rendering throws', async () => {
    const error = new Error('boom');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await mount({
      composerInput: {
        tags: [{ id: 'orders', label: 'Table', value: 'orders' }],
        tagPlacement: 'inline',
      },
      renderComposerTag: () => {
        throw error;
      },
    });

    expect(warn).toHaveBeenCalledWith(
      '[WebShell] inline tag renderContent failed',
      error,
    );
    expect(document.body.textContent).toContain('orders');

    warn.mockRestore();
  });

  // 【補足】ツールチップ描画関数（renderComposerTagTooltip）が例外を投げた場合も同様にフォールバックする。
  it('falls back when inline custom tag tooltip rendering throws', async () => {
    const error = new Error('bad tooltip');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await mount({
      composerInput: {
        tags: [{ id: 'orders', label: 'Table', value: 'orders' }],
        tagPlacement: 'inline',
      },
      renderComposerTagTooltip: () => {
        throw error;
      },
    });

    expect(warn).toHaveBeenCalledWith(
      '[WebShell] inline tag tooltip render failed',
      error,
    );
    expect(document.body.textContent).toContain('orders');

    warn.mockRestore();
  });

  // 【補足】カスタムツールチップがある場合はネイティブの title 属性を付けない（二重表示を防ぐ）。
  // 代わりに role="tooltip" 要素の id を aria-describedby で関連付け、アクセシビリティを保つ。
  it.each([undefined, 'file'] as const)(
    'uses a custom inline tooltip without a native title for kind %s',
    async (kind) => {
      await mount({
        composerInput: {
          tags: [{ id: 'orders', kind, label: 'Table', value: 'orders' }],
          tagPlacement: 'inline',
        },
        renderComposerTagTooltip: () => 'Details',
      });

      const tooltip = document.body.querySelector('[role="tooltip"]');
      expect(tooltip?.textContent).toBe('Details');
      expect(tooltip?.parentElement?.getAttribute('title')).toBeNull();
      expect(tooltip?.id).toBeTruthy();
      expect(tooltip?.parentElement?.getAttribute('aria-describedby')).toBe(
        tooltip?.id,
      );
    },
  );

  // 【補足】ツールチップ要素の DOM 追加（appendChild）自体が失敗した場合のフォールバック検証。
  // 1. HTMLElement.prototype.appendChild をスパイし、role="tooltip" の追加時だけ例外を投げる
  // 2. catch 内（console.warn が呼ばれた時点）でチップに title="Details" が設定済みであること、
  //    かつツールチップ用 React ルートの unmount がまだ呼ばれていないことを確認する
  // 3. その後、unmount は遅延実行で 1 回だけ呼ばれ、失敗したツールチップ要素は非表示のまま残る
  // Root.prototype.unmount を監視するために、ダミーの probeRoot を作ってプロトタイプを取り出している。
  it('falls back to a native title when attaching an inline tooltip fails', async () => {
    const error = new Error('append failed');
    const appendChild = HTMLElement.prototype.appendChild;
    let failingTooltip: HTMLElement | null = null;
    let readFailingChipTitle: (() => string) | null = null;
    let dispatchOnFailingChip: ((event: Event) => boolean) | null = null;
    const appendChildSpy = vi
      .spyOn(HTMLElement.prototype, 'appendChild')
      .mockImplementation(function (child) {
        if (
          child instanceof HTMLElement &&
          child.getAttribute('role') === 'tooltip'
        ) {
          failingTooltip = child;
          readFailingChipTitle = () => this.title;
          dispatchOnFailingChip = (event) => this.dispatchEvent(event);
          throw error;
        }
        return appendChild.call(this, child);
      });
    // The failed tooltip root's unmount is only observable from inside the
    // catch: mount()'s act() drains the deferred microtask before returning.
    // 失敗したツールチップ用ルートの unmount は catch の内側でしか観測できない。
    // mount() の act() は、遅延されたマイクロタスクを返る前に流し切ってしまうため。
    const probeRoot = createRoot(document.createElement('span'));
    const unmount = vi.spyOn(
      Object.getPrototypeOf(probeRoot) as Root,
      'unmount',
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {
      expect(readFailingChipTitle?.()).toBe('Details');
      // Root.unmount() flushes sync work across ALL roots, which would re-enter
      // CodeMirror mid-update (#12826), so it must not run inside the catch.
      // Root.unmount() は全ルートの同期処理をフラッシュするので、CodeMirror の更新途中に再入してしまう
      // （#12826）。そのため catch の中で実行してはならない。
      expect(unmount).not.toHaveBeenCalled();
    });

    try {
      await mount({
        composerInput: {
          tags: [{ id: 'orders', label: 'Table', value: 'orders' }],
          tagPlacement: 'inline',
        },
        renderComposerTagTooltip: () => 'Details',
      });

      expect(warn).toHaveBeenCalledWith(
        '[WebShell] inline tag tooltip render failed',
        error,
      );
      // Deferred, not skipped: the failed root is still unmounted exactly once.
      // 省略ではなく遅延: 失敗したルートもちゃんと 1 回だけ unmount される。
      expect(unmount).toHaveBeenCalledTimes(1);
      const chip = document.body.querySelector('[title="Details"]');
      expect(chip).not.toBeNull();
      expect(document.body.querySelector('[role="tooltip"]')).toBeNull();
      dispatchOnFailingChip?.(new MouseEvent('mouseenter'));
      expect(failingTooltip?.style.display).toBe('none');
    } finally {
      warn.mockRestore();
      unmount.mockRestore();
      probeRoot.unmount();
      appendChildSpy.mockRestore();
    }
  });

  // 【補足】セキュリティ: アイコン URL に "javascript:" のような危険なスキームが指定されたら、
  // DOM にもスタイルにも出力しない（CSS の url() 経由の XSS 対策）。
  it('guards inline mask icon sources', async () => {
    await mount({
      composerInput: {
        tags: [
          {
            id: 'orders',
            label: 'Table',
            value: 'orders',
            icon: 'javascript:alert(1)',
          },
        ],
        tagPlacement: 'inline',
      },
    });

    expect(document.body.innerHTML).not.toContain('javascript:alert');
    expect(
      document.body.querySelector('[style*="--composer-tag-icon-url"]'),
    ).toBeNull();
  });

  // 【補足】組み込みの種類（extension / mcp / skill）はマスクアイコン、file はファイル形式アイコンで描画される。
  it('renders built-in icons for inline composer tags', async () => {
    const kinds = ['extension', 'file', 'mcp', 'skill'] as const;
    await mount({
      composerInput: {
        tags: kinds.map((kind) => ({
          id: `${kind}:reference`,
          kind,
          value: kind,
          serialized: `@${kind}:reference`,
        })),
        tagPlacement: 'inline',
      },
    });

    expect(
      document.body.querySelectorAll('[style*="--composer-tag-icon-url"]'),
    ).toHaveLength(kinds.length - 1);
    expect(
      document.body.querySelector('[data-file-type-icon="file"]'),
    ).not.toBeNull();
  });

  // 【補足】インラインタグも「添付あり」（hasAttachments）として扱う。タグを全部消すと本文も空に戻り、
  // プレースホルダーが再表示される。
  it('reports inline composer tags as attachments', async () => {
    await mount();

    expect(latest!.handle.hasAttachments()).toBe(false);
    expect(latest!.hasAttachments).toBe(false);

    act(() => {
      latest!.addTags(
        [{ id: 'orders', value: 'orders', serialized: '@orders' }],
        { placement: 'inline' },
      );
    });
    expect(latest!.handle.hasAttachments()).toBe(true);
    expect(latest!.hasAttachments).toBe(true);

    act(() => {
      latest!.removeInlineTags();
    });
    expect(latest!.handle.hasAttachments()).toBe(false);
    expect(latest!.hasAttachments).toBe(false);
    expect(latest!.viewRef.current!.state.doc.toString()).toBe('');
    expect(document.body.querySelector('.cm-placeholder')).not.toBeNull();
  });

  // 【補足】チップの削除ボタンで消すと、前後の本文は残り、チップの元テキスト（"@orders"）も本文から消える。
  it('preserves surrounding text when an inline tag chip is removed', async () => {
    await mount();

    act(() => {
      latest!.insertText('please review ');
      latest!.addTags(
        [{ id: 'orders', value: 'orders', serialized: '@orders' }],
        { placement: 'inline' },
      );
      latest!.insertText(' now');
    });
    expect(latest!.hasAttachments).toBe(true);

    const removeButton = document.body.querySelector(
      'button[aria-label="Remove orders"]',
    ) as HTMLButtonElement | null;
    expect(removeButton).not.toBeNull();
    act(() => {
      removeButton!.click();
    });

    const text = latest!.viewRef.current!.state.doc.toString();
    expect(text).toContain('please review');
    expect(text).toContain('now');
    // The chip's serialized text must be removed from the doc, not just its
    // decoration — uncovered text would be submitted as plain prompt text.
    // チップのシリアライズ済みテキストは、装飾だけでなく本文からも削除されなければならない。
    // 装飾の外れたテキストが残ると、普通のプロンプト文字列として送信されてしまう。
    expect(text).not.toContain('@orders');
    expect(latest!.hasAttachments).toBe(false);
  });

  // 【補足】末尾配置（position: 'end'）のインラインタグ追加（アップロード完了時などを想定【推測】）が、
  // カーソル位置やフォーカスを奪わずに文書末尾へ追記されることを確認する。
  it('appends end-placed inline tags without stealing focus', async () => {
    await mount();

    act(() => {
      latest!.insertText('draft text');
    });
    const view = latest!.viewRef.current!;
    // Caret sits mid-text; an end-placement insert must still append.
    // カーソルは文中にあるが、末尾配置の挿入はそれでも末尾に追記しなければならない。
    act(() => {
      view.dispatch({ selection: { anchor: 5 } });
    });
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    expect(document.activeElement).toBe(outside);

    act(() => {
      latest!.addTags(
        [{ id: 'orders', value: 'orders', serialized: '@orders' }],
        { placement: 'inline', position: 'end' },
      );
    });

    const doc = view.state.doc.toString();
    // A boundary separates the appended reference from the preceding text,
    // and the caret stays where the user left it (no teleport to doc end).
    // 追記した参照と直前の本文の間には区切り（空白）が入り、カーソルはユーザーが置いた位置のまま
    // （文末へ飛ばない）。
    expect(doc).toBe('draft text @orders ');
    expect(view.state.selection.main.from).toBe(5);
    expect(document.activeElement).toBe(outside);

    // The end-placed tag must become a real chip decoration: a wrong
    // effect-range offset would leave the doc text correct but decorate the
    // wrong span, breaking the remove button and atomic-range behavior.
    // 末尾配置のタグは実際のチップ装飾にならなければならない。エフェクト範囲のオフセットを誤ると、
    // 本文は正しいのに別の範囲が装飾され、削除ボタンや atomic range（チップを 1 文字のように扱う動作）が壊れる。
    expect(latest!.hasAttachments).toBe(true);
    const removeButton = document.body.querySelector(
      'button[aria-label="Remove orders"]',
    ) as HTMLButtonElement | null;
    expect(removeButton).not.toBeNull();
    act(() => {
      removeButton!.click();
    });
    // The remove button deletes the chip's serialized text (separator
    // spacing aside), restoring the pre-upload content.
    // 削除ボタンはチップのシリアライズ済みテキストを消し（区切りの空白は別として）、追加前の内容に戻す。
    const removed = view.state.doc.toString();
    expect(removed).not.toContain('@orders');
    expect(removed.trim()).toBe('draft text');
    expect(latest!.hasAttachments).toBe(false);
    outside.remove();
  });

  // 【補足】削除ボタンではなく文書編集（全選択削除）で最後のタグが消えた場合も、hasAttachments が更新される。
  it('updates inline tag state when a document change removes the last tag', async () => {
    await mount();

    act(() => {
      latest!.addTags(
        [{ id: 'orders', value: 'orders', serialized: '@orders' }],
        { placement: 'inline' },
      );
    });
    expect(latest!.hasAttachments).toBe(true);

    const view = latest!.viewRef.current!;
    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: '' },
      });
    });

    expect(latest!.hasAttachments).toBe(false);
  });

  // 【補足】送信時に先頭の空白をトリムしても、インラインタグの注釈範囲がトリム後の位置（0〜9）に
  // 正しく補正されて送られることを確認する。
  it('keeps inline tags after trimming leading whitespace on submit', async () => {
    const { onSubmit } = await mount();

    act(() => {
      latest!.setText('  ');
      latest!.addTags(
        [{ id: 'orders', value: 'orders', serialized: '<table />' }],
        { placement: 'inline' },
      );
      latest!.insertText('explain');
      latest!.submitText();
    });

    expect(onSubmit).toHaveBeenCalledWith(
      '<table /> explain',
      undefined,
      undefined,
      expect.any(Function),
      {
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
        inputAnnotations: [
          {
            end: 9,
            reference: {
              id: 'orders',
              serialized: '<table />',
              value: 'orders',
            },
            start: 0,
            text: '<table />',
            type: 'reference',
          },
        ],
      },
    );
  });

  // 【補足】↑ で履歴を呼び出すと、保存されていた生テキスト（"<context ...>" を含む）をパーサーで
  // 解析し、タグ部分をチップとして復元する（エディタ上の表示は "orders" で、生の serialized は見えない）。
  // 再送信時は元のプロンプト文字列と、タグ位置の注釈が渡る。↓ で下書きに戻ればチップは消える。
  it('restores parsed inline tags when arrow keys browse prompt history', async () => {
    const serialized = '<context id="orders">orders</context>';
    const prompt = `inspect ${serialized} now`;
    const parseUserMessageContent: UserMessageContentParser = (content) => {
      if (content !== prompt) return undefined;
      return [
        { type: 'text', text: 'inspect ' },
        {
          type: 'tag',
          tag: { id: 'orders', value: 'orders', serialized },
        },
        { type: 'text', text: ' now' },
      ];
    };
    const { onSubmit } = await mount({ parseUserMessageContent });

    act(() => {
      latest!.setText(prompt);
      latest!.submitText();
      latest!.setText('draft');
    });

    const editor = container!.querySelector('.cm-content')!;
    act(() => {
      editor.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowUp',
          code: 'ArrowUp',
          bubbles: true,
        }),
      );
    });

    expect(editor.textContent).toContain('inspect');
    expect(editor.textContent).toContain('orders');
    expect(editor.textContent).not.toContain(serialized);

    act(() => latest!.submitText());
    expect(onSubmit).toHaveBeenLastCalledWith(
      prompt,
      undefined,
      undefined,
      expect.any(Function),
      {
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
        inputAnnotations: [
          expect.objectContaining({
            start: 8,
            end: 8 + serialized.length,
            text: serialized,
            reference: expect.objectContaining({ id: 'orders', serialized }),
          }),
        ],
      },
    );

    act(() => {
      latest!.setText('draft');
      editor.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowUp',
          code: 'ArrowUp',
          bubbles: true,
        }),
      );
      editor.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          code: 'ArrowDown',
          bubbles: true,
        }),
      );
    });
    expect(latest!.getText()).toBe('draft');
    expect(editor.textContent).not.toContain('orders');
  });

  // 【補足】シェルモードの履歴（コマンド履歴）は生のコマンド文字列として復元し、タグ解析をしない
  // （パーサーを呼ばない）。シェルコマンドにチップが混ざると実行内容が変わってしまうため。
  it('restores shell history as raw command text without parsing tags', async () => {
    const serialized = '<context id="orders">orders</context>';
    const command = `echo ${serialized}`;
    const parseUserMessageContent = vi.fn<UserMessageContentParser>(
      (content) =>
        content === command
          ? [
              { type: 'text', text: 'echo ' },
              {
                type: 'tag',
                tag: { id: 'orders', value: 'orders', serialized },
              },
            ]
          : undefined,
    );
    await mount({ parseUserMessageContent });

    act(() => {
      latest!.setShellMode(true);
    });
    act(() => {
      latest!.setText(command);
      latest!.submitText();
      latest!.setText('draft');
    });

    const editor = container!.querySelector('.cm-content')!;
    act(() => {
      editor.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowUp',
          code: 'ArrowUp',
          bubbles: true,
        }),
      );
    });

    expect(latest!.getText()).toBe(command);
    expect(editor.textContent).toBe(command);
    expect(
      editor.querySelectorAll('button[aria-label^="Remove "]'),
    ).toHaveLength(0);
    expect(parseUserMessageContent).not.toHaveBeenCalled();
  });

  // 【補足】上部タグ（top placement）付きの下書きから ↑ で履歴に入るとタグは一旦外れ、
  // ↓ で下書きに戻ったときにタグも復元される。
  it('restores draft top tags after ArrowDown exits prompt history', async () => {
    const historyText = 'previous prompt';
    const draftText = 'draft prompt';
    const draftTag = {
      id: 'file:draft.txt',
      value: 'draft.txt',
      serialized: '@draft.txt',
    };
    await mount();

    act(() => {
      latest!.setText(historyText);
      latest!.submitText();
      latest!.setText(draftText);
      latest!.addTags([draftTag]);
    });

    const editor = container!.querySelector('.cm-content')!;
    act(() => {
      editor.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowUp',
          code: 'ArrowUp',
          bubbles: true,
        }),
      );
    });

    expect(latest!.getText()).toBe(historyText);
    expect(latest!.composerTags).toEqual([]);

    act(() => {
      editor.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          code: 'ArrowDown',
          bubbles: true,
        }),
      );
    });

    expect(latest!.getText()).toBe(draftText);
    expect(latest!.composerTags).toEqual([draftTag]);
  });

  // 【補足】上と同じことをシェルモードの履歴でも確認する。
  it('restores draft top tags after ArrowDown exits shell history', async () => {
    const commandText = 'echo previous';
    const draftText = 'git status';
    const draftTag = {
      id: 'file:draft.txt',
      value: 'draft.txt',
      serialized: '@draft.txt',
    };
    await mount();
    act(() => latest!.setShellMode(true));
    act(() => {
      latest!.setText(commandText);
      latest!.submitText();
      latest!.setText(draftText);
      latest!.addTags([draftTag]);
    });

    const editor = container!.querySelector('.cm-content')!;
    const press = (key: 'ArrowUp' | 'ArrowDown') =>
      act(() => {
        editor.dispatchEvent(
          new KeyboardEvent('keydown', { key, code: key, bubbles: true }),
        );
      });

    press('ArrowUp');
    expect(latest!.getText()).toBe(commandText);
    expect(latest!.composerTags).toEqual([]);

    press('ArrowDown');
    expect(latest!.getText()).toBe(draftText);
    expect(latest!.composerTags).toEqual([draftTag]);
  });

  // 【補足】↑ で履歴移動中にパネルから別のエントリを呼び出した後は、その呼び出し内容が新たな「下書き」に
  // なり、元の下書きのタグを復元しない。
  it('does not restore old draft tags after paging from a panel recall', async () => {
    await mount();
    act(() => {
      latest!.setText('previous prompt');
      latest!.submitText();
      latest!.setText('draft prompt');
      latest!.addTags([
        { id: 'file:draft.txt', value: 'draft.txt', serialized: '@draft.txt' },
      ]);
    });
    act(() => pressHistoryKey('ArrowUp'));
    act(() => latest!.searchState.restoreSearchMatch!('selected prompt'));
    act(() => pressHistoryKey('ArrowUp'));
    act(() => pressHistoryKey('ArrowDown'));
    expect(latest!.getText()).toBe('selected prompt');
    expect(latest!.composerTags).toEqual([]);
  });

  // 【補足】シェルモードで履歴パネルからコマンドを「編集（restoreSearchMatch）」または「実行（submitSearchMatch）」
  // した場合、元の下書きのタグは破棄される。実行時は "!" を付けたシェルコマンドとして送信され、
  // 以降の ↑/↓ の戻り先はパネル操作後の状態（編集ならそのコマンド、実行なら空）になる。
  it.each(['edit', 'run'] as const)(
    'discards the shell draft tags when using the history panel to %s a command',
    async (action) => {
      localStorage.setItem(
        'qwen-web-shell-command-history',
        JSON.stringify(['echo selected', 'echo recent']),
      );
      const { onSubmit } = await mount();
      act(() => latest!.setShellMode(true));
      act(() => {
        latest!.setText('echo draft');
        latest!.addTags([
          {
            id: 'file:draft.txt',
            value: 'draft.txt',
            serialized: '@draft.txt',
          },
        ]);
      });
      act(() => pressHistoryKey('ArrowUp'));
      expect(latest!.getText()).toBe('echo recent');
      expect(latest!.composerTags).toEqual([]);

      if (action === 'edit') {
        act(() => latest!.searchState.restoreSearchMatch!('echo selected'));
      } else {
        act(() => latest!.searchState.submitSearchMatch('echo selected'));
        expect(onSubmit).toHaveBeenCalledWith(
          '!echo selected',
          undefined,
          undefined,
        );
      }
      const panelDraft = action === 'edit' ? 'echo selected' : '';
      expect(latest!.getText()).toBe(panelDraft);
      act(() => pressHistoryKey('ArrowUp'));
      expect(latest!.getText()).toBe(
        action === 'edit' ? 'echo recent' : 'echo selected',
      );
      act(() => pressHistoryKey('ArrowDown'));
      expect(latest!.getText()).toBe(panelDraft);
      expect(latest!.composerTags).toEqual([]);
    },
  );

  // 【補足】シェル履歴とプロンプト履歴はそれぞれ独立した履歴（command-history / history キー）を持つ。
  // シェル履歴の閲覧中にプロンプトモードへ切り替えても、シェル側の下書きタグは保持され、
  // シェルモードに戻って ↓ で下書きまで戻るとタグが復元される。
  it('keeps shell draft tags with shell history when switching to prompt history', async () => {
    localStorage.setItem(
      'qwen-web-shell-command-history',
      JSON.stringify(['echo recent']),
    );
    localStorage.setItem(
      'qwen-web-shell-history',
      JSON.stringify(['previous prompt']),
    );
    await mount();
    const draftTag = {
      id: 'file:draft.txt',
      value: 'draft.txt',
      serialized: '@draft.txt',
    };
    act(() => latest!.setShellMode(true));
    act(() => {
      latest!.setText('echo draft');
      latest!.addTags([draftTag]);
    });
    act(() => pressHistoryKey('ArrowUp'));
    expect(latest!.getText()).toBe('echo recent');
    expect(latest!.composerTags).toEqual([]);

    act(() => latest!.setShellMode(false));
    act(() => pressHistoryKey('ArrowUp'));
    expect(latest!.getText()).toBe('previous prompt');
    act(() => pressHistoryKey('ArrowDown'));
    expect(latest!.getText()).toBe('echo recent');
    expect(latest!.composerTags).toEqual([]);

    act(() => latest!.setShellMode(true));
    act(() => pressHistoryKey('ArrowDown'));
    expect(latest!.getText()).toBe('echo draft');
    expect(latest!.composerTags).toEqual([draftTag]);
  });

  // 【補足】履歴検索（Ctrl-R 相当）で Tab（入力欄へ呼び出し）・検索結果の選択・Enter（そのまま送信）の
  // いずれでも、タグがチップとして復元され、送信時には注釈付きで渡る。
  // handleSearchKeyDown には React の KeyboardEvent 型が必要なので、必要なプロパティだけ持つ
  // オブジェクトを as unknown as でキャストして渡している（TypeScript の型アサーション）。
  it('restores tags when Tab or a search-result selection recalls history', async () => {
    const serialized = '<context id="search-orders">orders</context>';
    const prompt = `inspect ${serialized} now`;
    const parseUserMessageContent: UserMessageContentParser = (content) =>
      content === prompt
        ? [
            { type: 'text', text: 'inspect ' },
            {
              type: 'tag',
              tag: { id: 'orders', value: 'orders', serialized },
            },
            { type: 'text', text: ' now' },
          ]
        : undefined;
    const { onSubmit } = await mount({ parseUserMessageContent });

    act(() => {
      latest!.setText(prompt);
      latest!.submitText();
      latest!.setText('draft');
      latest!.searchState.openHistorySearch();
    });

    const preventDefault = vi.fn();
    act(() => {
      latest!.searchState.handleSearchKeyDown({
        key: 'Tab',
        nativeEvent: { isComposing: false },
        preventDefault,
      } as unknown as React.KeyboardEvent<HTMLInputElement>);
    });

    const editor = container!.querySelector('.cm-content')!;
    expect(preventDefault).toHaveBeenCalled();
    expect(editor.textContent).toContain('orders');
    expect(editor.textContent).not.toContain(serialized);

    act(() => latest!.searchState.restoreSearchMatch?.(prompt));
    expect(editor.textContent).toContain('orders');
    expect(editor.textContent).not.toContain(serialized);

    act(() => {
      latest!.setText('draft');
      latest!.searchState.openHistorySearch();
    });
    act(() => {
      latest!.searchState.handleSearchKeyDown({
        key: 'Enter',
        nativeEvent: { isComposing: false },
        preventDefault: vi.fn(),
      } as unknown as React.KeyboardEvent<HTMLInputElement>);
    });
    expect(onSubmit).toHaveBeenLastCalledWith(
      prompt,
      undefined,
      undefined,
      expect.any(Function),
      {
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
        inputAnnotations: [
          expect.objectContaining({
            start: 8,
            end: 8 + serialized.length,
            text: serialized,
            reference: expect.objectContaining({ id: 'orders', serialized }),
          }),
        ],
      },
    );
  });

  // 【補足】上部に古いタグ（stale）が残っていても、Ctrl-R で履歴を直接送信するときはそれを前置しない。
  // 送るのは履歴の内容とその注釈だけ。
  it('does not prepend stale top tags when Ctrl-R submits a recalled inline tag', async () => {
    const serialized = '<context id="search-stale-orders">orders</context>';
    const prompt = `inspect ${serialized} now`;
    const parseUserMessageContent: UserMessageContentParser = (content) =>
      content === prompt
        ? [
            { type: 'text', text: 'inspect ' },
            {
              type: 'tag',
              tag: { id: 'orders', value: 'orders', serialized },
            },
            { type: 'text', text: ' now' },
          ]
        : undefined;
    const { onSubmit } = await mount({ parseUserMessageContent });

    act(() => {
      latest!.setText(prompt);
      latest!.submitText();
    });
    act(() => {
      latest!.addTags([
        {
          id: 'stale',
          value: 'stale',
          serialized: '<context id="stale">stale</context>',
        },
      ]);
    });
    expect(latest!.composerTags).toHaveLength(1);

    act(() => {
      latest!.setText('draft');
      latest!.searchState.openHistorySearch();
    });
    act(() => {
      latest!.searchState.handleSearchKeyDown({
        key: 'Enter',
        nativeEvent: { isComposing: false },
        preventDefault: vi.fn(),
      } as unknown as React.KeyboardEvent<HTMLInputElement>);
    });

    expect(onSubmit).toHaveBeenLastCalledWith(
      prompt,
      undefined,
      undefined,
      expect.any(Function),
      {
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
        inputAnnotations: [
          expect.objectContaining({
            start: 8,
            end: 8 + serialized.length,
            text: serialized,
            reference: expect.objectContaining({ id: 'orders', serialized }),
          }),
        ],
      },
    );
  });

  // 【補足】フォローアップ提案が表示中でも、Ctrl-R で選んだ履歴テキストを送信する（提案文を送らない）。
  it('submits the selected plain Ctrl-R history text instead of a visible followup', async () => {
    const historyText = 'inspect the orders';
    localStorage.setItem(
      'qwen-web-shell-history',
      JSON.stringify([historyText]),
    );
    const { onSubmit } = await mount({
      followupState: {
        isVisible: true,
        shownAt: Date.now(),
        suggestion: 'inspect the orders table and summarize',
      },
    });

    act(() => {
      latest!.setText('draft');
      latest!.searchState.openHistorySearch();
      latest!.searchState.submitSearchMatch(historyText);
    });

    expect(onSubmit).toHaveBeenLastCalledWith(
      historyText,
      undefined,
      undefined,
      expect.any(Function),
      {
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
      },
    );
  });

  // 【補足】パーサーの出力が元テキストと一致しない（serialized が別物）場合は、履歴の原文をそのまま使い、
  // 注釈は付けずに送信する（誤った範囲情報を送らない安全策）。
  it('keeps history source text and skips annotations for mismatched parser output', async () => {
    const prompt = '<context id="orders">orders</context>';
    const parseUserMessageContent: UserMessageContentParser = (content) =>
      content === prompt
        ? [
            {
              type: 'tag',
              tag: {
                id: 'orders',
                value: 'orders',
                serialized: '<context id="other">other</context>',
              },
            },
          ]
        : undefined;
    const { onSubmit } = await mount({ parseUserMessageContent });

    act(() => {
      latest!.setText(prompt);
      latest!.submitText();
      latest!.setText('draft');
    });

    const editor = container!.querySelector('.cm-content')!;
    act(() => {
      editor.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowUp',
          code: 'ArrowUp',
          bubbles: true,
        }),
      );
    });

    expect(editor.textContent).toContain(prompt);
    act(() => latest!.submitText());
    expect(onSubmit).toHaveBeenLastCalledWith(
      prompt,
      undefined,
      undefined,
      expect.any(Function),
      {
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
      },
    );
  });

  // 【補足】履歴検索からの送信が拒否（onSubmit が false）された場合、入力欄にプロンプトを戻し、
  // タグもチップとして復元する。1 回目の onSubmit は通常送信（undefined=受理）、2 回目が拒否。
  it('restores tags when a history search submission is rejected', async () => {
    const serialized = '<context id="rejected-orders">orders</context>';
    const prompt = `inspect ${serialized} now`;
    const parseUserMessageContent: UserMessageContentParser = (content) =>
      content === prompt
        ? [
            { type: 'text', text: 'inspect ' },
            {
              type: 'tag',
              tag: { id: 'orders', value: 'orders', serialized },
            },
            { type: 'text', text: ' now' },
          ]
        : undefined;
    const onSubmit = vi
      .fn()
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce(false);
    await mount({ onSubmit, parseUserMessageContent });

    act(() => {
      latest!.setText(prompt);
      latest!.submitText();
      latest!.searchState.submitSearchMatch(prompt);
    });

    const editor = container!.querySelector('.cm-content')!;
    expect(onSubmit).toHaveBeenLastCalledWith(
      prompt,
      undefined,
      undefined,
      expect.any(Function),
      {
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
        inputAnnotations: [
          expect.objectContaining({
            start: 8,
            end: 8 + serialized.length,
            text: serialized,
            reference: expect.objectContaining({ id: 'orders', serialized }),
          }),
        ],
      },
    );
    expect(editor.textContent).toContain('orders');
    expect(editor.textContent).not.toContain(serialized);
  });
});

// 【補足】ここからはトップレベルの it（describe 外）。送信の「保留中の継続処理」と下書きの同一性に関するテスト。
// capacity continuation（容量待ち＝ホストが送信を一旦保留し、後で再開する処理【推測】）を、
// ユーザーが下書きを編集したら無効化する（古い内容で再開させない）。
it('invalidates a pending capacity continuation when the composer draft changes', async () => {
  const onSubmit = vi.fn(() => false);
  await mount({ onSubmit });
  act(() => {
    latest!.setText('original');
    latest!.submitText();
  });
  // 【補足】onSubmit の第 5 引数（ComposerSubmitMetadata）の isCurrentDraft() は「送信した下書きが今も
  // 入力欄の内容と同一か」を返す。一度でも編集されたら、同じ文字列に戻しても false のまま（編集世代で判定）。
  const metadata = onSubmit.mock.calls[0]?.[4] as unknown as {
    isCurrentDraft(): boolean;
  };
  expect(metadata.isCurrentDraft()).toBe(true);
  act(() => latest!.setText('new draft'));
  expect(metadata.isCurrentDraft()).toBe(false);
  act(() => latest!.setText('original'));
  expect(metadata.isCurrentDraft()).toBe(false);
});

// 【補足】リトライ用に保持された下書きが、最初のセッション割り当て（新規タスク→セッション作成）を
// またいでも入力欄に残り、受理（call[3] = commitAccepted）されたときにだけクリアされることを確認する。
// retainDraftDuringSessionCreation(cb) はセッション作成処理を cb の中で行わせ、その間に起きる
// セッション切替を「同じ下書きの移動」として扱うための API。onSessionAllocated で新 ID を通知する。
// allowSessionAssignment: true は「セッション ID の付与による変化は同一とみなす」オプション。
// onSubmit.mock.calls[0] を as unknown as でタプル型にキャストして引数を取り出している。
it('retains the guarded retry draft across its initial session allocation and clears it only on acceptance', async () => {
  const onSubmit = vi.fn(() => false);
  const mounted = await mount({ onSubmit, atWorkspaceCwd: '/work/b' });
  act(() => {
    latest!.setText('original');
    latest!.submitText();
  });
  const call = onSubmit.mock.calls[0] as unknown as [
    string,
    unknown,
    unknown,
    () => void,
    import('./useComposerCore').ComposerSubmitMetadata,
  ];
  await call[4].retainDraftDuringSessionCreation!(
    async (onSessionAllocated) => {
      onSessionAllocated('created-session');
      mounted.switchSession('created-session', '/work/b');
      await act(async () => {});
      expect(latest!.getText()).toBe('original');
      expect(call[4].isCurrentDraft!({ allowSessionAssignment: true })).toBe(
        true,
      );
      act(() => call[3]());
    },
  );
  expect(latest!.getText()).toBe('');
});

// 【補足】セッション作成中に、新規セッションではなく既存の別セッション B に切り替わった場合、
// それは同じ下書きの移動ではない（isCurrentDraft=false）。B の下書きはそのまま表示・保存される。
it('unrelated existing session keeps its draft during retry creation', async () => {
  const onSubmit = vi.fn(() => false);
  const mounted = await mount({ onSubmit, atWorkspaceCwd: '/work/b' });
  localStorage.setItem(getSessionDraftKey('existing-b'), 'B draft');
  act(() => {
    latest!.setText('original');
    latest!.submitText();
  });
  const call = onSubmit.mock.calls[0] as unknown as [
    string,
    unknown,
    unknown,
    () => void,
    import('./useComposerCore').ComposerSubmitMetadata,
  ];
  await call[4].retainDraftDuringSessionCreation!(async () => {
    mounted.switchSession('existing-b', '/work/b');
    await act(async () => {});
    expect(call[4].isCurrentDraft!({ allowSessionAssignment: true })).toBe(
      false,
    );
    expect(latest!.getText()).toBe('B draft');
    expect(localStorage.getItem(getSessionDraftKey('existing-b'))).toBe(
      'B draft',
    );
  });
});
// 【補足】上の状況で後から受理（commit）されても、無関係な B の下書きを消さない。
it('late acceptance does not clear unrelated existing session draft', async () => {
  const onSubmit = vi.fn(() => false);
  const mounted = await mount({ onSubmit, atWorkspaceCwd: '/work/b' });
  localStorage.setItem(getSessionDraftKey('existing-b'), 'B draft');
  act(() => {
    latest!.setText('original');
    latest!.submitText();
  });
  const call = onSubmit.mock.calls[0] as unknown as [
    string,
    unknown,
    unknown,
    () => void,
    import('./useComposerCore').ComposerSubmitMetadata,
  ];
  await call[4].retainDraftDuringSessionCreation!(async () => {
    mounted.switchSession('existing-b', '/work/b');
    await act(async () => {});
    act(() => call[3]());
    expect(latest!.getText()).toBe('B draft');
  });
});

// 【補足】下書き添付（IndexedDB）と送信受理・セッション切替・アンマウントの競合を網羅するテスト群。
// seed() はテスト用 IndexedDB に、指定セッションの下書き添付を事前投入するヘルパー。
describe('composer draft attachment races', () => {
  function seed(
    fake: ReturnType<typeof createFakeIndexedDB>,
    session: string,
    attachments: unknown,
  ) {
    if (!fake.stores.has('attachments'))
      fake.db.createObjectStore('attachments');
    fake.db.seed('attachments', getSessionDraftKey(session), attachments);
  }

  // 【補足】添付だけの下書きを持ったままアンマウントした後で、ホストが受理して
  // clearComposerDraftIfMatches（本文 '' と一致すれば消す）を呼んだら、IndexedDB のアーカイブも消える。
  // コンポーネントが居なくても、モジュールレベルの関数で後始末できることの確認。
  it('clears an attachment-only archive when a host accepts after unmount', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    await mount({ sessionId: 'session-a' });
    await flushDraftAttachments();
    act(() =>
      latest!.handle.restoreImages([{ data: 'sent', media_type: 'image/png' }]),
    );
    await flushDraftAttachments();
    act(() => root!.unmount());
    clearComposerDraftIfMatches(SESSION_A_DRAFT_KEY, '');
    await flushDraftAttachments();
    expect(fake.stores.get('attachments')?.has(SESSION_A_DRAFT_KEY)).toBe(
      false,
    );
    root = null;
  });

  // 【補足】captureComposerDraftGuard はホスト側の後始末用ガード（「下書きが変わっていないか」を返す関数）。
  // 本文が同じでも新しい添付が追加されたら「変わった」と判定されなければならない。
  it('invalidates a host cleanup guard when a newer attachment is staged', async () => {
    vi.stubGlobal('indexedDB', createFakeIndexedDB().factory);
    await mount({ sessionId: 'session-a' });
    await flushDraftAttachments();
    act(() => latest!.setText('same text'));
    const isDraftUnchanged = captureComposerDraftGuard(SESSION_A_DRAFT_KEY);
    expect(isDraftUnchanged()).toBe(true);
    act(() =>
      latest!.handle.restoreFiles([
        { name: 'new.txt', media_type: 'text/plain', text: 'unsent' },
      ]),
    );
    expect(isDraftUnchanged()).toBe(false);
  });

  // 【補足】新規タスク（ワークスペース /work）で送信→セッション作成→受理、の間にさまざまな操作が
  // 挟まった場合の下書き（本文・添付）の行き先を検証する表駆動テスト。action ごとの意味:
  // - switch / new pending / unmount: 受理前に別セッション・新規タスク・アンマウントへ離れる
  // - attachments-only: 本文なし・添付だけの送信
  // - text / file: セッション作成後、受理前に本文 or ファイルを追加（＝新しい下書き）
  // - edit before allocation / unscoped edit before allocation: セッション割当前に編集
  //   （unscoped はワークスペース未確定）
  // 期待結果: 送信後に編集が無ければ受理で下書きは消える。編集があれば（keepDraft）新セッションの
  // キーに下書き（本文と添付）が残り、戻ってきたときに復元される。pending-task キーは常に消える。
  it.each([
    'switch',
    'new pending',
    'unmount',
    'attachments-only',
    'text',
    'file',
    'edit before allocation',
    'unscoped edit before allocation',
  ])('handles migrated draft acceptance after %s', async (action) => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    const cwd = action.startsWith('unscoped') ? undefined : '/work';
    const onSubmit = vi.fn(() => false);
    const mounted = await mount({ onSubmit, atWorkspaceCwd: cwd });
    await flushDraftAttachments();
    const image = { data: 'migration-X', media_type: 'image/png' };
    const file = { name: 'X.txt', media_type: 'text/plain', text: 'X bytes' };
    const newer = { name: 'Y.txt', media_type: 'text/plain', text: 'Y bytes' };
    const submittedText =
      action === 'attachments-only' ? '' : 'submitted draft';
    act(() => {
      latest!.setText(submittedText);
      latest!.handle.restoreImages([image]);
      latest!.handle.restoreFiles([file]);
      latest!.submitText();
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const call = onSubmit.mock.calls[0] as unknown as [
      string,
      unknown,
      unknown,
      ComposerSubmitCommit,
      import('./useComposerCore').ComposerSubmitMetadata,
    ];
    expect(call.slice(0, 3)).toEqual([submittedText, [image], [file]]);
    const editedBefore = action.endsWith('edit before allocation');
    if (editedBefore) act(() => latest!.setText('new unsent draft'));
    await call[4].retainDraftDuringSessionCreation!(async (allocated) => {
      allocated('created-session');
      mounted.switchSession('created-session', cwd);
      await flushDraftAttachments();
      expect(call[4].isCurrentDraft!({ allowSessionAssignment: true })).toBe(
        !editedBefore,
      );
      if (action === 'text') act(() => latest!.setText('new unsent draft'));
      if (action === 'file') act(() => latest!.handle.restoreFiles([newer]));
      if (action === 'unmount') act(() => root!.unmount());
      else
        mounted.switchSession(
          action === 'new pending' ? undefined : 'session-b',
          cwd,
        );
      act(() => call[3]());
      await flushDraftAttachments();
    });
    const keepDraft = editedBefore || action === 'text' || action === 'file';
    if (cwd)
      expect(localStorage.getItem(getPendingTaskDraftKey(cwd))).toBeNull();
    expect(
      fake.stores
        .get('attachments')
        ?.get(getSessionDraftKey('created-session')),
    ).toEqual(
      keepDraft
        ? { images: [image], files: action === 'file' ? [file, newer] : [file] }
        : undefined,
    );
    if (action === 'unmount') {
      container!.remove();
      await mount({ sessionId: 'created-session', atWorkspaceCwd: cwd });
    } else mounted.switchSession('created-session', cwd);
    await flushDraftAttachments();
    expect(latest!.getText()).toBe(
      editedBefore || action === 'text'
        ? 'new unsent draft'
        : keepDraft
          ? 'submitted draft'
          : '',
    );
    expect(latest!.pastedImages).toEqual(keepDraft ? [image] : []);
    expect(latest!.pastedFiles).toEqual(
      keepDraft ? (action === 'file' ? [file, newer] : [file]) : [],
    );
  });

  // 【補足】送信済み画像を、セッション作成中に削除した後の受理の扱い:
  // - active / leave / unmount: 画像を消しただけ → 受理で下書き全体を消す
  // - new text / edit undo / new file: 本文やファイルを変更 → 新しい下書きとして残す
  //   （edit undo は一度変えてから元に戻したケース。文字列が同じでも「編集された」と扱う）
  // 画像を消した時点で isCurrentDraft は false になる（送信時の内容と一致しない）。
  it.each(['active', 'leave', 'unmount', 'new text', 'edit undo', 'new file'])(
    'handles allocation after removing a submitted image (%s)',
    async (action) => {
      const fake = createFakeIndexedDB();
      vi.stubGlobal('indexedDB', fake.factory);
      const onSubmit = vi.fn(() => false);
      const mounted = await mount({ onSubmit, atWorkspaceCwd: '/work' });
      await flushDraftAttachments();
      const image = { data: 'submitted image', media_type: 'image/png' };
      const file = { name: 'sent.txt', media_type: 'text/plain', text: 'sent' };
      const newer = { name: 'new.txt', media_type: 'text/plain', text: 'new' };
      act(() => {
        latest!.setText('original');
        latest!.handle.restoreImages([image]);
        latest!.handle.restoreFiles([file]);
        latest!.submitText();
      });
      const call = onSubmit.mock.calls[0] as unknown as [
        string,
        unknown,
        unknown,
        ComposerSubmitCommit,
        import('./useComposerCore').ComposerSubmitMetadata,
      ];
      await call[4].retainDraftDuringSessionCreation!(async (allocated) => {
        act(() => {
          latest!.removeImage(0);
          if (action === 'new text' || action === 'edit undo')
            latest!.setText('new draft');
          if (action === 'edit undo') latest!.setText('original');
          if (action === 'new file') latest!.handle.restoreFiles([newer]);
        });
        allocated('created-session');
        mounted.switchSession('created-session', '/work');
        await flushDraftAttachments();
        expect(call[4].isCurrentDraft!({ allowSessionAssignment: true })).toBe(
          false,
        );
        if (action === 'leave') mounted.switchSession('session-b', '/work');
        if (action === 'unmount') act(() => root!.unmount());
        act(() => call[3]());
        await flushDraftAttachments();
      });
      const keepDraft = ['new text', 'edit undo', 'new file'].includes(action);
      const text = action === 'new text' ? 'new draft' : 'original';
      const key = getSessionDraftKey('created-session');
      expect(localStorage.getItem(getPendingTaskDraftKey('/work'))).toBeNull();
      expect(localStorage.getItem(key)).toBe(keepDraft ? text : null);
      expect(fake.stores.get('attachments')?.get(key)).toEqual(
        keepDraft
          ? {
              images: [],
              files: action === 'new file' ? [file, newer] : [file],
            }
          : undefined,
      );
      if (action === 'unmount') {
        container!.remove();
        await mount({ sessionId: 'created-session', atWorkspaceCwd: '/work' });
      } else mounted.switchSession('created-session', '/work');
      await flushDraftAttachments();
      expect(latest!.getText()).toBe(keepDraft ? text : '');
      expect(latest!.pastedImages).toEqual([]);
      expect(latest!.pastedFiles).toEqual(
        keepDraft ? (action === 'new file' ? [file, newer] : [file]) : [],
      );
    },
  );

  // 【補足】セッション作成中に画像の読み込みが進行中なら、送信・retryLast・履歴検索からの送信の
  // いずれの経路でも送信できないこと。FileReader.prototype.readAsDataURL をスパイして読み込みを
  // 保留させ、release() で本来の処理を再開させている。
  it('keeps a reader busy through allocation for every submission entry', async () => {
    vi.stubGlobal('indexedDB', createFakeIndexedDB().factory);
    const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(() => false);
    localStorage.setItem(
      getPromptHistoryStorageKey('/work'),
      JSON.stringify(['prior prompt']),
    );
    const mounted = await mount({ onSubmit, atWorkspaceCwd: '/work' });
    await flushDraftAttachments();
    act(() => {
      latest!.setText('submitted');
      latest!.submitText();
    });
    const metadata = onSubmit.mock.calls[0][4]!;
    let release!: () => void;
    const read = FileReader.prototype.readAsDataURL;
    const held = vi
      .spyOn(FileReader.prototype, 'readAsDataURL')
      .mockImplementation(function (this: FileReader, blob: Blob) {
        release = () => read.call(this, blob);
      });
    try {
      act(() =>
        latest!.ingestFiles([
          new File(['png'], 'loading.png', { type: 'image/png' }),
        ]),
      );
      await flushDraftAttachments();
      await metadata.retainDraftDuringSessionCreation!(async (allocated) => {
        allocated('created-session');
        mounted.switchSession('created-session', '/work');
        await flushDraftAttachments();
        expect(latest!.pendingImageBatchCount).toBe(1);
        expect(latest!.canSubmit).toBe(false);
        act(() => {
          latest!.submitText();
          latest!.handle.retryLast();
          latest!.searchState.submitSearchMatch('history');
        });
        expect(onSubmit).toHaveBeenCalledTimes(1);
        release();
        await waitForImageIngestion();
        expect(latest!.canSubmit).toBe(true);
        expect(latest!.pastedImages).toHaveLength(1);
      });
    } finally {
      held.mockRestore();
    }
  });

  // 【補足】送信直後に画像を外した下書きでも、受理されたら（別セッションへ離れていても）下書きは消える。
  it.each([false, true])(
    'clears an accepted draft after removing its submitted image (leave: %s)',
    async (leave) => {
      vi.stubGlobal('indexedDB', createFakeIndexedDB().factory);
      let accepted: ComposerSubmitCommit | undefined;
      const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
        (_text, _images, _files, commit) => {
          accepted = commit;
          return false;
        },
      );
      const mounted = await mount({ sessionId: 'session-a', onSubmit });
      await flushDraftAttachments();
      act(() => {
        latest!.setText('sent text');
        latest!.handle.restoreImages([
          { data: 'sent-X', media_type: 'image/png' },
        ]);
        latest!.submitText();
        latest!.removeImage(0);
      });
      if (leave) mounted.switchSession('session-b', undefined);
      act(() => accepted!());
      await flushDraftAttachments();
      expect(localStorage.getItem(SESSION_A_DRAFT_KEY)).toBeNull();
      if (leave) mounted.switchSession('session-a', undefined);
      expect(latest!.getText()).toBe('');
      expect(latest!.pastedImages).toEqual([]);
    },
  );

  // 【補足】ホストが useLayoutEffect（描画直後・ブラウザ描画前に同期実行されるエフェクト）で
  // 画像・ファイルを復元した場合、IndexedDB からの下書き添付の復元がそれを上書きせず、両方を併合する。
  // IndexedDB が使えない環境（storageAvailable=false）ではホストの添付だけが残る。
  // mount() を使わず、独自の Composer コンポーネントで最小構成を描画している。
  it.each([false, true])(
    'preserves host attachments restored during layout (storage available: %s)',
    async (storageAvailable) => {
      const fake = createFakeIndexedDB();
      vi.stubGlobal('indexedDB', storageAvailable ? fake.factory : undefined);
      const archived = {
        name: 'archived.txt',
        media_type: 'text/plain',
        text: 'old bytes',
      };
      seed(fake, 'session-a', { images: [], files: [archived] });
      localStorage.setItem(SESSION_A_DRAFT_KEY, 'saved text');
      const image = { data: 'host image', media_type: 'image/png' };
      const file = { name: 'host.txt', media_type: 'text/plain', text: 'host' };
      function Composer() {
        const composer = useComposerCore({
          sessionId: 'session-a',
          onSubmit: vi.fn(),
          commands: [],
          editorTheme: {},
        });
        latest = composer;
        useLayoutEffect(() => {
          composer.handle.restoreImages([image]);
          composer.handle.restoreFiles([file]);
        }, [composer.handle]);
        return <div ref={composer.containerRef} />;
      }
      container = document.createElement('div');
      document.body.append(container);
      root = createRoot(container);
      act(() =>
        root!.render(
          <I18nProvider language="en">
            <Composer />
          </I18nProvider>,
        ),
      );
      await flushDraftAttachments();
      expect(latest!.getText()).toBe('saved text');
      expect(latest!.pastedImages).toEqual([image]);
      expect(latest!.pastedFiles).toEqual(
        storageAvailable ? [file, archived] : [file],
      );
    },
  );

  // 【補足】同じセッションの入力欄が 2 つ同時に存在する（メイン画面と分割ペイン split pane）場合、
  // 下書き（本文・画像・ファイル・タグ・注釈）が両者で共有・同期されることを検証する大きなシナリオテスト。
  // 流れ:
  // 1. メインで本文と画像 x を入力 → ペインを開くと同じ内容が表示され、ペインが復元したファイル y もメインに反映
  // 2. （add のみ）メインで送信して受理待ちにし、ペインで画像読み込み中は両方とも送信不可。
  //    古い受理（acceptOldMain）が来ても進行中の読み込みを abort しない
  // 3. タグ・インラインタグ・本文・ファイル・注釈の追加/削除が相互に反映される
  //    （ただし相手側のカーソル位置は動かさない）
  // 4. 最後に edit ごとの操作（受理・Managed の受理・送信・履歴検索からの送信・クリア）を行い、
  //    IndexedDB のアーカイブと再描画後の状態が期待どおりか（add だけは新しい内容が残る）を確認する
  it.each([
    'add',
    'clear',
    'submit',
    'search submit',
    'managed accept',
  ] as const)(
    'shares the session draft between retained main and split composers (%s)',
    async (edit) => {
      const fake = createFakeIndexedDB();
      vi.stubGlobal('indexedDB', fake.factory);
      const composers = {} as Record<'main' | 'pane', UseComposerCoreReturn>;
      const submissions = { main: vi.fn(), pane: vi.fn() };
      let acceptOldMain: ComposerSubmitCommit | undefined;
      function Composer({
        slot,
        sessionId,
      }: {
        slot: 'main' | 'pane';
        sessionId: string;
      }) {
        const composer = useComposerCore({
          sessionId,
          onSubmit: submissions[slot],
          commands: [],
          editorTheme: {},
        });
        composers[slot] = composer;
        useLayoutEffect(() => {
          if (slot === 'pane') composer.handle.restoreFiles([y]);
        }, [composer.handle, slot]);
        return <div ref={composer.containerRef} />;
      }
      container = document.createElement('div');
      document.body.append(container);
      root = createRoot(container);
      const render = (mainSession: string, showPane: boolean) => {
        act(() => {
          root!.render(
            <I18nProvider language="en">
              <Composer key="main" slot="main" sessionId={mainSession} />
              {showPane && (
                <Composer key="pane" slot="pane" sessionId="session-a" />
              )}
            </I18nProvider>,
          );
        });
      };
      const x = { data: 'main-X', media_type: 'image/png' };
      const y = { name: 'Y.txt', media_type: 'text/plain', text: 'pane-Y' };
      const z = { name: 'Z.txt', media_type: 'text/plain', text: 'main-Z' };
      render('session-a', false);
      await flushDraftAttachments();
      act(() => {
        composers.main.setText('main text');
        composers.main.handle.restoreImages([x]);
      });
      await flushDraftAttachments();
      render('session-a', true);
      await flushDraftAttachments();
      expect(composers.pane.pastedImages).toEqual([x]);
      expect(composers.pane.getText()).toBe('main text');
      act(() => undo(composers.pane.viewRef.current!));
      expect(composers.pane.getText()).toBe('main text');
      expect(composers.main.getText()).toBe('main text');
      expect(composers.main.pastedFiles).toEqual([y]);
      act(() => composers.pane.removeFile(0));
      expect(composers.main.pastedFiles).toEqual([]);
      if (edit === 'add') {
        submissions.main.mockImplementationOnce(
          (_text, _images, _files, accepted) => {
            acceptOldMain = accepted;
            return false;
          },
        );
        act(() => composers.main.submitText());
        let release!: () => void;
        const read = FileReader.prototype.readAsDataURL;
        const held = vi
          .spyOn(FileReader.prototype, 'readAsDataURL')
          .mockImplementation(function (this: FileReader, blob: Blob) {
            release = () => read.call(this, blob);
          });
        act(() =>
          composers.pane.ingestFiles([
            new File(['png'], 'loading.png', { type: 'image/png' }),
          ]),
        );
        await flushDraftAttachments();
        expect(composers.main.canSubmit).toBe(false);
        expect(composers.pane.canSubmit).toBe(false);
        act(() => composers.pane.submitText());
        expect(submissions.pane).not.toHaveBeenCalled();
        const abort = vi.spyOn(FileReader.prototype, 'abort');
        act(() => acceptOldMain!());
        expect(abort).not.toHaveBeenCalled();
        release();
        await vi.waitFor(async () => {
          await flushDraftAttachments();
          expect(composers.main.pendingImageBatchCount).toBe(0);
          expect(composers.pane.pendingImageBatchCount).toBe(0);
          expect(composers.main.canSubmit).toBe(true);
          expect(composers.pane.canSubmit).toBe(true);
          expect(composers.pane.pastedImages).toHaveLength(2);
        });
        abort.mockRestore();
        held.mockRestore();
        act(() => composers.main.removeImage(1));
        expect(composers.pane.pastedImages).toEqual([x]);
      }
      const tag = {
        id: 'shared-file',
        kind: 'file' as const,
        value: 'shared.txt',
        serialized: '@shared.txt',
      };
      act(() => composers.main.addTags([tag], { placement: 'top' }));
      expect(composers.pane.composerTags).toEqual([tag]);
      act(() => composers.pane.removeTopTag(tag.id));
      expect(composers.main.composerTags).toEqual([]);
      act(() =>
        composers.main.addTags([tag], { placement: 'inline', position: 'end' }),
      );
      expect(
        getInlineComposerTags(composers.pane.viewRef.current!).map(
          (entry) => entry.id,
        ),
      ).toEqual([tag.id]);
      act(() =>
        composers.main.searchState.restoreSearchMatch!('temporary history'),
      );
      expect(composers.pane.getText()).toContain('main text');
      act(() => {
        composers.pane.setText('pane text');
        composers.pane.handle.restoreFiles([y]);
      });
      expect(composers.main.getText()).toBe('pane text');
      act(() => {
        composers.pane.viewRef.current!.dispatch({ selection: { anchor: 4 } });
        composers.main.setText('pane text!');
      });
      expect(composers.pane.viewRef.current!.state.selection.main.anchor).toBe(
        4,
      );
      act(() => composers.main.setText('pane text'));
      expect(getInlineComposerTags(composers.main.viewRef.current!)).toEqual(
        [],
      );
      expect(composers.main.pastedFiles).toEqual([y]);
      act(() => composers.main.handle.restoreFiles([z]));
      expect(composers.pane.pastedFiles).toEqual([y, z]);
      act(() => composers.pane.removeFile(0));
      expect(composers.main.pastedFiles).toEqual([z]);
      const annotation = {
        start: 0,
        end: 4,
        text: 'pane',
        reference: {
          id: 'file:shared',
          kind: 'file' as const,
          value: 'shared.txt',
        },
      };
      act(() => composers.main.handle.restoreInputAnnotations([annotation]));
      act(() => {
        if (edit === 'add') {
          composers.pane.handle.restoreFiles([y]);
          expect(acceptOldMain).toBeTypeOf('function');
          acceptOldMain!();
        } else if (edit === 'managed accept') {
          clearComposerDraftIfMatches(SESSION_A_DRAFT_KEY, 'pane text');
        } else if (edit === 'submit') composers.pane.submitText();
        else if (edit === 'search submit') {
          composers.pane.searchState.openHistorySearch();
          composers.pane.searchState.submitSearchMatch('from history');
        } else {
          composers.main.searchState.restoreSearchMatch!('old history');
          composers.main.handle.clear();
        }
      });
      if (edit === 'submit') {
        expect(submissions.pane).toHaveBeenCalledWith(
          'pane text',
          [x],
          [z],
          expect.any(Function),
          expect.objectContaining({ inputAnnotations: [annotation] }),
        );
      }
      await flushDraftAttachments();
      const expected =
        edit === 'add' ? { images: [x], files: [z, y] } : undefined;
      const archive = () =>
        fake.stores.get('attachments')?.get(SESSION_A_DRAFT_KEY);
      expect(archive()).toEqual(expected);
      render('session-a', false);
      expect(composers.main.pastedImages).toEqual(edit === 'add' ? [x] : []);
      expect(composers.main.getText()).toBe(edit === 'add' ? 'pane text' : '');
      render('session-b', false);
      await flushDraftAttachments();
      expect(archive()).toEqual(expected);
      render('session-a', false);
      await flushDraftAttachments();
      expect(composers.main.pastedImages).toEqual(edit === 'add' ? [x] : []);
      expect(composers.main.pastedFiles).toEqual(edit === 'add' ? [z, y] : []);
    },
  );

  // 【補足】旧インスタンスで送信→アンマウント→再マウントした新インスタンスで編集（添付・本文・タグ）した後に、
  // 旧インスタンスの受理（commit）が届いても、新しい下書きを消さないこと。
  // IndexedDB が使える/使えない両方の環境で、本文・添付・タグがそれぞれ保持されるかを確認する。
  it.each(
    [true, false].flatMap((storageAvailable) =>
      ['attachment', 'text', 'tag'].map((edit) => ({ storageAvailable, edit })),
    ),
  )(
    'preserves a newer remounted draft when the old instance accepts ($edit edit, storage available: $storageAvailable)',
    async ({ storageAvailable, edit }) => {
      const fake = createFakeIndexedDB();
      vi.stubGlobal('indexedDB', storageAvailable ? fake.factory : undefined);
      let commit: ComposerSubmitCommit | undefined;
      const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
        (_text, _images, _files, accepted) => {
          commit = accepted;
          return false;
        },
      );
      const x = { data: 'submitted-X', media_type: 'image/png' };
      const y = { name: 'Y.txt', media_type: 'text/plain', text: 'unsent-Y' };
      const tag = {
        id: 'file:new',
        kind: 'file' as const,
        value: 'new',
        serialized: '@new',
        metadata: { managedFile: { text: 'new bytes' } },
      };
      await mount({
        sessionId: 'session-a',
        onSubmit,
        persistFileReferences: true,
      });
      await flushDraftAttachments();
      act(() => {
        latest!.handle.restoreImages([x]);
        latest!.setText('same text');
        latest!.submitText();
      });
      act(() => root!.unmount());
      container!.remove();
      await mount({ sessionId: 'session-a', persistFileReferences: true });
      await flushDraftAttachments();
      act(() => {
        if (edit === 'text') latest!.setText('new unsent text');
        else if (edit === 'tag') latest!.addTags([tag], { placement: 'top' });
        else latest!.handle.restoreFiles([y]);
      });
      await flushDraftAttachments();
      expect(localStorage.getItem(SESSION_A_DRAFT_KEY)).toBe('same text');
      act(() => commit!());
      await flushDraftAttachments();
      expect(localStorage.getItem(SESSION_A_DRAFT_KEY)).toBe('same text');
      if (storageAvailable) {
        expect(
          fake.stores.get('attachments')?.get(SESSION_A_DRAFT_KEY),
        ).toEqual({
          images: [x],
          files: edit === 'attachment' ? [y] : [],
        });
      }
      act(() => root!.unmount());
      container!.remove();
      await mount({ sessionId: 'session-a', persistFileReferences: true });
      await flushDraftAttachments();
      expect(latest!.getText()).toBe(
        edit === 'text' ? 'new unsent text' : 'same text',
      );
      expect(latest!.pastedImages).toEqual(storageAvailable ? [x] : []);
      expect(latest!.pastedFiles).toEqual(
        storageAvailable && edit === 'attachment' ? [y] : [],
      );
      expect(latest!.composerTags).toEqual(edit === 'tag' ? [tag] : []);
    },
  );

  // 【補足】セッション切替と同時に添付機能が無効になる（capability の切替が一度に起きる）場合、
  // 離れる側（A）のアーカイブも、まだ読んでいない移動先（B）のアーカイブも消さない。
  // A に戻って有効化されれば復元される。deferGets=true は読み出し保留中のケース。
  it.each([false, true])(
    'preserves outgoing and unread destination archives during an atomic capability switch (read pending: %s)',
    async (deferGets) => {
      const fake = createFakeIndexedDB({ deferGets });
      vi.stubGlobal('indexedDB', fake.factory);
      const image = { data: 'A image', media_type: 'image/png' };
      const file = { name: 'A.txt', media_type: 'text/plain', text: 'A file' };
      const bFile = { name: 'B.txt', media_type: 'text/plain', text: 'B file' };
      seed(fake, 'session-a', { images: [image], files: [file] });
      seed(fake, 'session-b', { images: [], files: [bFile] });
      const mounted = await mount({
        sessionId: 'session-a',
        attachmentsEnabled: true,
      });
      await flushDraftAttachments();
      mounted.switchSession('session-b', '/work/b', false);
      fake.releaseLoads();
      await flushDraftAttachments();
      expect(latest!.pastedImages).toEqual([]);
      expect(latest!.pastedFiles).toEqual([]);
      expect(fake.stores.get('attachments')?.get(SESSION_A_DRAFT_KEY)).toEqual({
        images: [image],
        files: [file],
      });
      expect(
        fake.stores.get('attachments')?.get(getSessionDraftKey('session-b')),
      ).toEqual({ images: [], files: [bFile] });
      mounted.switchSession('session-a', undefined, true);
      await flushDraftAttachments();
      fake.releaseLoads();
      await flushDraftAttachments();
      expect(latest!.pastedImages).toEqual([image]);
      expect(latest!.pastedFiles).toEqual([file]);
    },
  );

  // 【補足】セッション ID より先にスコープ（composerScopeKey）やワークスペースなどの文脈が変わる
  // （中間状態を経由する）場合でも、離れる A のアーカイブを保持し、戻れば復元される。
  // switchSession の引数は (セッションID, ワークスペース, 添付可否, スコープキー)。
  it('preserves the departing archive when target context changes before session ID', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    const image = { data: 'A image', media_type: 'image/png' };
    seed(fake, 'session-a', { images: [image], files: [] });
    const mounted = await mount({
      sessionId: 'session-a',
      atWorkspaceCwd: '/work',
      composerScopeKey: '/work',
      attachmentsEnabled: true,
    });
    await flushDraftAttachments();
    mounted.switchSession('session-a', undefined, false, 'live');
    await flushDraftAttachments();
    mounted.switchSession('session-b', undefined, false, 'live');
    await flushDraftAttachments();
    mounted.switchSession('session-a', '/work', true, '/work');
    await flushDraftAttachments();
    expect(latest!.pastedImages).toEqual([image]);
    expect(fake.stores.get('attachments')?.get(SESSION_A_DRAFT_KEY)).toEqual({
      images: [image],
      files: [],
    });
  });

  // 【補足】同一セッションのままワークスペース情報が確定し、同時に添付が有効になったら復元する。
  // その後、添付保持中に無効化されると、保持していた添付を破棄し、アーカイブも削除する
  // （"drops held attachments ..." と同じ方針）。
  it('restores on re-enabling while same-session workspace metadata resolves', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    const image = { data: 'A image', media_type: 'image/png' };
    seed(fake, 'session-a', { images: [image], files: [] });
    const mounted = await mount({
      sessionId: 'session-a',
      attachmentsEnabled: false,
    });
    mounted.switchSession('session-a', '/work', true);
    await flushDraftAttachments();
    expect(latest!.pastedImages).toEqual([image]);
    mounted.setAttachmentsEnabled(false);
    await flushDraftAttachments();
    expect(latest!.pastedImages).toEqual([]);
    expect(fake.stores.get('attachments')?.has(SESSION_A_DRAFT_KEY)).toBe(
      false,
    );
  });

  // 【補足】無効状態で始まったセッションで、一時的な文脈変更（live スコープ）が取り消されて元の文脈・
  // 有効状態に戻った場合、無効中に読まなかったアーカイブを復元する。
  it('restores a previously disabled archive when a pending context change is cancelled', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    const image = { data: 'A image', media_type: 'image/png' };
    seed(fake, 'session-a', { images: [image], files: [] });
    const mounted = await mount({
      sessionId: 'session-a',
      composerScopeKey: '/work',
      attachmentsEnabled: false,
    });
    mounted.switchSession('session-a', undefined, false, 'live');
    mounted.switchSession('session-a', '/work', true, '/work');
    await flushDraftAttachments();
    expect(latest!.pastedImages).toEqual([image]);
  });

  // 【補足】同一セッションでワークスペースが確定しても（読み出し保留中でも）、添付を保持し送信可能になる。
  it.each([false, true])(
    'keeps same-session attachments when workspace resolves (read pending: %s)',
    async (deferGets) => {
      const fake = createFakeIndexedDB({ deferGets });
      vi.stubGlobal('indexedDB', fake.factory);
      const image = { data: 'archived', media_type: 'image/png' };
      seed(fake, 'session-a', { images: [image], files: [] });
      const mounted = await mount({ sessionId: 'session-a' });
      await flushDraftAttachments();
      mounted.switchSession('session-a', '/work');
      fake.releaseLoads();
      await flushDraftAttachments();
      expect(latest!.pastedImages).toEqual([image]);
      expect(latest!.canSubmit).toBe(true);
    },
  );

  // 【補足】ホストからの自動送信（composerInput.submit: true）は、下書き添付の復元を待ってから
  // 1 回だけ行い、復元された画像も一緒に送る。途中でワークスペース情報だけ確定しても送信を取り消さない。
  it('keeps a waiting host submission when only workspace metadata resolves', async () => {
    const fake = createFakeIndexedDB({ deferGets: true });
    vi.stubGlobal('indexedDB', fake.factory);
    const image = { data: 'archived', media_type: 'image/png' };
    seed(fake, 'session-a', { images: [image], files: [] });
    const onSubmit = vi.fn();
    const mounted = await mount({
      sessionId: 'session-a',
      onSubmit,
      composerInput: { text: 'host prompt', submit: true },
    });
    await flushDraftAttachments();
    mounted.switchSession('session-a', '/work');
    fake.releaseLoads();
    await flushDraftAttachments();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0].slice(0, 2)).toEqual([
      'host prompt',
      [image],
    ]);
  });

  // 【補足】新規タスク下書き（pending-task キー）の添付が、ワークスペース確定時に復元されること。
  // ワークスペース確定前にホストが追加したファイルは、アーカイブのファイルより前に並んで併合される。
  // 保存済み本文があれば本文も復元される。
  it.each([
    [false, false],
    [true, false],
    [true, true],
  ])(
    'restores pending attachments when workspace resolves (new attachment: %s, stored text: %s)',
    async (addAttachment, hasStoredText) => {
      const fake = createFakeIndexedDB({ deferGets: true });
      vi.stubGlobal('indexedDB', fake.factory);
      const image = { data: 'archived', media_type: 'image/png' };
      const archived = {
        name: 'old.txt',
        media_type: 'text/plain',
        text: 'old',
      };
      const added = { name: 'new.txt', media_type: 'text/plain', text: 'new' };
      fake.db.createObjectStore('attachments');
      const key = getPendingTaskDraftKey('/work');
      fake.db.seed('attachments', key, { images: [image], files: [archived] });
      if (hasStoredText) localStorage.setItem(key, 'older draft');
      const mounted = await mount();
      if (addAttachment) act(() => latest!.handle.restoreFiles([added]));
      mounted.switchSession(undefined, '/work');
      await flushDraftAttachments();
      fake.releaseLoads();
      await flushDraftAttachments();
      expect(latest!.pastedImages).toEqual([image]);
      expect(latest!.getText()).toBe(hasStoredText ? 'older draft' : '');
      expect(latest!.pastedFiles).toEqual(
        addAttachment ? [added, archived] : [archived],
      );
      expect(fake.stores.get('attachments')?.get(key)).toEqual({
        images: [image],
        files: addAttachment ? [added, archived] : [archived],
      });
    },
  );

  // 【補足】保存済みの添付アーカイブの読み出しが終わるまでは、本文が復元済みでも送信不可にする。
  // 通常送信・retryLast・シェル/履歴検索からの送信のどれも止まり、読み出し完了後に画像付きで送信できる。
  // （画像を付けたつもりの下書きが、画像なしで送られてしまう事故を防ぐ）
  it('waits for archived attachments before enabling or accepting submission', async () => {
    const fake = createFakeIndexedDB({ deferGets: true });
    vi.stubGlobal('indexedDB', fake.factory);
    const image = { data: 'archived-image', media_type: 'image/png' };
    seed(fake, 'session-a', { images: [image], files: [] });
    localStorage.setItem(SESSION_A_DRAFT_KEY, 'please review image');
    localStorage.setItem(
      getPromptHistoryStorageKey(),
      JSON.stringify(['from history']),
    );
    const onSubmit = vi.fn();
    await mount({ sessionId: 'session-a', onSubmit });
    await flushDraftAttachments();
    expect(latest!.getText()).toBe('please review image');
    expect(latest!.pastedImages).toEqual([]);
    expect(latest!.canSubmit).toBe(false);
    act(() => latest!.submitText());
    act(() => latest!.retryLast());
    act(() => latest!.setShellMode(true));
    act(() => latest!.searchState.submitSearchMatch('from history'));
    act(() => latest!.setShellMode(false));
    expect(onSubmit).not.toHaveBeenCalled();
    fake.releaseLoads();
    await flushDraftAttachments();
    expect(latest!.pastedImages).toEqual([image]);
    expect(latest!.canSubmit).toBe(true);
    act(() => latest!.submitText());
    expect(onSubmit.mock.calls[0][0]).toBe('please review image');
    expect(onSubmit.mock.calls[0][1]).toEqual([image]);
    await flushDraftAttachments();
    expect(fake.stores.get('attachments')?.has(SESSION_A_DRAFT_KEY)).toBe(
      false,
    );
  });

  // 【補足】復元中（読み出し保留中）にホストが同名の別内容ファイルを追加した場合、どちらも捨てず、
  // 後から届いたアーカイブ側を "notes (1).txt" に改名して両方保持する。
  it('keeps both same-name files added before and during a restore', async () => {
    const fake = createFakeIndexedDB({ deferGets: true });
    vi.stubGlobal('indexedDB', fake.factory);
    const archived = {
      name: 'notes.txt',
      media_type: 'text/plain',
      text: 'old unique content',
    };
    const newer = {
      name: 'notes.txt',
      media_type: 'text/plain',
      text: 'new different content',
    };
    seed(fake, 'session-a', { images: [], files: [archived] });
    await mount({ sessionId: 'session-a' });
    await flushDraftAttachments();
    act(() => latest!.handle.restoreFiles([newer]));
    fake.releaseLoads();
    await flushDraftAttachments();
    const files = [newer, { ...archived, name: 'notes (1).txt' }];
    expect(latest!.pastedFiles).toEqual(files);
    expect(fake.stores.get('attachments')?.get(SESSION_A_DRAFT_KEY)).toEqual({
      images: [],
      files,
    });
  });

  // 【補足】A で送信して B に切り替え、B の読み出し保留中に A が受理された場合でも、B の復元は
  // 正常に完了し送信可能になる。A のアーカイブは削除され、B のアーカイブは残る。
  // その後 C を経由して B に戻っても B の添付が復元される。
  it.each(['A prompt', ''])(
    'finishes B restore when A is accepted (text: %s)',
    async (text) => {
      const fake = createFakeIndexedDB({ deferGets: true });
      vi.stubGlobal('indexedDB', fake.factory);
      const bImage = { data: 'session-b-image', media_type: 'image/png' };
      seed(fake, 'session-b', { images: [bImage], files: [] });
      let commit: ComposerSubmitCommit | undefined;
      const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
        (_text, _images, _files, accepted) => {
          commit = accepted;
          return false;
        },
      );
      const mounted = await mount({ sessionId: 'session-a', onSubmit });
      await flushDraftAttachments();
      fake.releaseLoads();
      await flushDraftAttachments();
      act(() => {
        latest!.handle.restoreImages([
          { data: 'A image', media_type: 'image/png' },
        ]);
        latest!.setText(text);
        latest!.submitText();
      });
      mounted.switchSession('session-b', undefined);
      await flushDraftAttachments();
      expect(latest!.pastedImages).toEqual([]);
      act(() => commit!());
      fake.releaseLoads();
      await flushDraftAttachments();
      expect(latest!.pastedImages).toEqual([bImage]);
      expect(latest!.canSubmit).toBe(true);
      expect(fake.stores.get('attachments')?.has(SESSION_A_DRAFT_KEY)).toBe(
        false,
      );
      expect(
        fake.stores.get('attachments')?.get(getSessionDraftKey('session-b')),
      ).toEqual({ images: [bImage], files: [] });
      mounted.switchSession('session-c', undefined);
      await flushDraftAttachments();
      fake.releaseLoads();
      await flushDraftAttachments();
      mounted.switchSession('session-b', undefined);
      await flushDraftAttachments();
      fake.releaseLoads();
      await flushDraftAttachments();
      expect(latest!.pastedImages).toEqual([bImage]);
    },
  );
  // 【補足】A で画像 x 付きで送信した後、受理前に画像 y を追加（＋本文変更）して B へ移った場合、
  // 遅れて受理されても新しい下書き（x, y）は消さない。
  // 【推測】本文を変えていない場合も消さないのは、添付が増えて「送信時の内容と別物」になったため。
  it.each([false, true])(
    'keeps newer A attachments after late acceptance (text changed: %s)',
    async (changeText) => {
      const fake = createFakeIndexedDB();
      vi.stubGlobal('indexedDB', fake.factory);
      let commit: ComposerSubmitCommit | undefined;
      const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
        (_text, _images, _files, accepted) => {
          commit = accepted;
          return false;
        },
      );
      const x = { data: 'submitted-X', media_type: 'image/png' };
      const y = { data: 'new-unsent-Y', media_type: 'image/png' };
      const mounted = await mount({ sessionId: 'session-a', onSubmit });
      await flushDraftAttachments();
      act(() => {
        latest!.handle.restoreImages([x]);
        latest!.setText('submitted A');
        latest!.submitText();
      });
      expect(onSubmit.mock.calls[0][1]).toEqual([x]);
      act(() => {
        latest!.handle.restoreImages([y]);
        if (changeText) latest!.setText('new unsent A draft');
      });
      await flushDraftAttachments();
      mounted.switchSession('session-b', undefined);
      await flushDraftAttachments();
      expect(fake.stores.get('attachments')?.get(SESSION_A_DRAFT_KEY)).toEqual({
        images: [x, y],
        files: [],
      });
      act(() => commit!());
      await flushDraftAttachments();
      expect(fake.stores.get('attachments')?.get(SESSION_A_DRAFT_KEY)).toEqual({
        images: [x, y],
        files: [],
      });
      mounted.switchSession('session-a', undefined);
      await flushDraftAttachments();
      expect(latest!.getText()).toBe(
        changeText ? 'new unsent A draft' : 'submitted A',
      );
      expect(latest!.pastedImages).toEqual([x, y]);
    },
  );
  // 【補足】A→B→A と、どちらの読み出しも終わる前に行き来しても、A のアーカイブと
  // その間に追加したファイルの両方を保持する。
  it('keeps both archives through A-B-A switches before either read finishes', async () => {
    const fake = createFakeIndexedDB({ deferGets: true });
    vi.stubGlobal('indexedDB', fake.factory);
    const image = { data: 'archived', media_type: 'image/png' };
    seed(fake, 'session-a', { images: [image], files: [] });
    const mounted = await mount({ sessionId: 'session-a' });
    const added = { name: 'new.txt', media_type: 'text/plain', text: 'new' };
    act(() => latest!.handle.restoreFiles([added]));
    mounted.switchSession('session-b', undefined);
    await flushDraftAttachments();
    mounted.switchSession('session-a', undefined);
    await flushDraftAttachments();
    fake.releaseLoads();
    await flushDraftAttachments();
    expect(latest!.pastedImages).toEqual([image]);
    expect(latest!.pastedFiles).toEqual([added]);
    expect(fake.stores.get('attachments')?.get(SESSION_A_DRAFT_KEY)).toEqual({
      images: [image],
      files: [added],
    });
  });

  // 【補足】読み出し中に clear() してから新しい画像を追加した場合、遅れて届いた古いアーカイブ（old）を
  // 復活させず、新しい画像だけを残す。
  it('does not revive cleared attachments when new ones arrive during the read', async () => {
    const fake = createFakeIndexedDB({ deferGets: true });
    vi.stubGlobal('indexedDB', fake.factory);
    seed(fake, 'session-a', {
      images: [{ data: 'old', media_type: 'image/png' }],
      files: [],
    });
    await mount({ sessionId: 'session-a' });
    const image = { data: 'new', media_type: 'image/png' };
    act(() => {
      latest!.handle.clear();
      latest!.handle.restoreImages([image]);
    });
    fake.releaseLoads();
    await flushDraftAttachments();
    expect(latest!.pastedImages).toEqual([image]);
    expect(fake.stores.get('attachments')?.get(SESSION_A_DRAFT_KEY)).toEqual({
      images: [image],
      files: [],
    });
  });
  // 【補足】IndexedDB が開けない（failOpen: true）環境でも、添付保存の失敗で送信がブロックされないこと。
  it('allows submission after attachment storage fails', async () => {
    vi.stubGlobal('indexedDB', createFakeIndexedDB({ failOpen: true }).factory);
    const onSubmit = vi.fn();
    await mount({ sessionId: 'session-a', onSubmit });
    await flushDraftAttachments();
    act(() => latest!.setText('still usable'));
    expect(latest!.canSubmit).toBe(true);
    act(() => latest!.submitText());
    expect(onSubmit).toHaveBeenCalledWith(
      'still usable',
      undefined,
      undefined,
      expect.any(Function),
      expect.any(Object),
    );
  });
  // 【補足】ホストからの自動送信は、下書き添付の復元が終わるまで待つ。
  it('waits to auto-submit host input until its draft attachments restore', async () => {
    const fake = createFakeIndexedDB({ deferGets: true });
    vi.stubGlobal('indexedDB', fake.factory);
    const image = { data: 'archived-image', media_type: 'image/png' };
    seed(fake, 'session-a', { images: [image], files: [] });
    const onSubmit = vi.fn();
    await mount({
      sessionId: 'session-a',
      onSubmit,
      composerInput: { text: 'host prompt', submit: true },
    });
    await flushDraftAttachments();
    expect(onSubmit).not.toHaveBeenCalled();
    fake.releaseLoads();
    await flushDraftAttachments();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0].slice(0, 2)).toEqual([
      'host prompt',
      [image],
    ]);
  });
  // 【補足】自動送信の待機中にセッション切替・ユーザー編集・アンマウントが起きたら、その自動送信は取り消す。
  it.each(['switch', 'edit', 'unmount'])(
    'cancels waiting host submission after %s',
    async (action) => {
      const fake = createFakeIndexedDB({ deferGets: true });
      vi.stubGlobal('indexedDB', fake.factory);
      const onSubmit = vi.fn();
      const mounted = await mount({
        sessionId: 'session-a',
        onSubmit,
        composerInput: { text: 'host prompt', submit: true },
      });
      await flushDraftAttachments();
      if (action === 'switch') mounted.switchSession('session-b', undefined);
      else if (action === 'edit') act(() => latest!.setText('new draft'));
      else act(() => root?.unmount());
      await flushDraftAttachments();
      fake.releaseLoads();
      await flushDraftAttachments();
      expect(onSubmit).not.toHaveBeenCalled();
    },
  );
  // 【補足】読み出し中に追加して即削除したチップの処理が、まだ読んでいないアーカイブ（画像）を
  // 巻き込んで消さないこと。
  it('keeps unread archived attachments when a newly added chip is removed', async () => {
    const fake = createFakeIndexedDB({ deferGets: true });
    vi.stubGlobal('indexedDB', fake.factory);
    const image = { data: 'archived', media_type: 'image/png' };
    seed(fake, 'session-a', { images: [image], files: [] });
    await mount({ sessionId: 'session-a' });
    act(() => {
      latest!.handle.restoreFiles([
        { name: 'temporary.txt', media_type: 'text/plain', text: 'temporary' },
      ]);
      latest!.removeFile(0);
    });
    fake.releaseLoads();
    await flushDraftAttachments();
    expect(latest!.pastedImages).toEqual([image]);
    expect(latest!.pastedFiles).toEqual([]);
    expect(fake.stores.get('attachments')?.get(SESSION_A_DRAFT_KEY)).toEqual({
      images: [image],
      files: [],
    });
  });
});

// 【補足】エディタに Enter キーの keydown を送るヘルパー（送信操作の模擬）。
function pressEnter() {
  container!.querySelector('.cm-content')!.dispatchEvent(
    new KeyboardEvent('keydown', {
      key: 'Enter',
      code: 'Enter',
      bubbles: true,
      cancelable: true,
    }),
  );
}

// 【補足】フォローアップ提案（AI が次に入力しそうな文を薄く表示する機能）と送信の関係を検証するテスト群。
// onAcceptFollowup は提案が受理されたときに呼ばれるホストのコールバック（モック）。
describe('useComposerCore follow-up submission', () => {
  const followupState = {
    isVisible: true,
    shownAt: 0,
    suggestion: 'inspect the orders table',
  };

  // 【補足】添付がある場合は、Enter でもボタン（submitText）でも、提案文ではなく入力済みの本文（空なら空）と
  // 添付だけを送信し、提案は受理しない。
  it.each([
    { name: 'photo.png', type: 'image/png', text: '', method: 'Enter' },
    { name: 'notes.txt', type: 'text/plain', text: '', method: 'Enter' },
    { name: 'photo.png', type: 'image/png', text: 'inspect', method: 'button' },
  ])(
    'submits $name via $method with only the draft text',
    async ({ name, type, text, method }) => {
      const onAcceptFollowup = vi.fn();
      const { onSubmit } = await mount({ followupState, onAcceptFollowup });
      act(() => {
        latest!.setText(text);
        latest!.ingestFiles([new File(['contents'], name, { type })]);
      });
      await waitForImageIngestion();
      const { pastedImages, pastedFiles } = latest!;
      expect(pastedImages.length + pastedFiles.length).toBe(1);

      act(() => {
        if (method === 'Enter') pressEnter();
        else latest!.submitText();
      });

      expect(onSubmit).toHaveBeenCalledOnce();
      expect(onSubmit.mock.calls[0]!.slice(0, 3)).toEqual([
        text,
        pastedImages.length ? pastedImages : undefined,
        pastedFiles.length ? pastedFiles : undefined,
      ]);
      expect(onAcceptFollowup).not.toHaveBeenCalled();
    },
  );

  // 【補足】添付の取り込み中に Enter を押しても送信されず、提案も受理されない。
  it('keeps the suggestion unaccepted if Enter is pressed during attachment ingestion', async () => {
    const onAcceptFollowup = vi.fn();
    const { onSubmit } = await mount({ followupState, onAcceptFollowup });

    act(() => {
      latest!.ingestFiles([
        new File(['contents'], 'notes.txt', { type: 'text/plain' }),
      ]);
      pressEnter();
    });

    expect(onSubmit).not.toHaveBeenCalled();
    expect(onAcceptFollowup).not.toHaveBeenCalled();
    await waitForImageIngestion();
  });

  // 【補足】本文も添付も空の状態で Enter を押すと、提案文を受理して送信する（onAcceptFollowup に
  // 'enter' と skipOnAccept: true が渡る）。
  it('accepts and submits a visible suggestion with Enter in an empty draft', async () => {
    const onAcceptFollowup = vi.fn();
    const { onSubmit } = await mount({ followupState, onAcceptFollowup });

    act(() => pressEnter());

    expect(onSubmit).toHaveBeenCalledOnce();
    expect(onSubmit.mock.calls[0]![0]).toBe(followupState.suggestion);
    expect(onAcceptFollowup).toHaveBeenCalledExactlyOnceWith('enter', {
      skipOnAccept: true,
    });
  });
});

// 【補足】prepareSubmit（送信前の確定処理 = finalizer）のゲートを検証するテスト群。
// 本番では components/ChatEditor.tsx が音声入力中だけ prepareSubmit を渡し、送信前に録音を止めて
// 最終的な書き起こし（transcript）を入力欄へ挿入させる。フックは prepareSubmit の完了を await してから
// 下書きを読み取って送信し、その間は submitPreparing=true・追加の送信は無視・セッション切替や
// アンマウント・reject で送信を取り消す。
describe('useComposerCore prepareSubmit gate', () => {
  // 【補足】完了タイミングをテスト側で制御できる prepareSubmit を作る。release() を呼ぶまで
  // Promise（gate）が解決しないため、「準備中」の状態を自由に作れる（Java の CountDownLatch に近い使い方）。
  function deferredPrepare() {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prepareSubmit = vi.fn(() => gate);
    return { prepareSubmit, release };
  }

  // 【補足】submitText は準備完了まで送信を待ち、準備中に挿入された文字（音声の書き起こし ' dictated'）も
  // 含めて送信する。送信後は入力欄が空になり submitPreparing も false に戻る。
  it('submitText waits for prepareSubmit and sends text inserted during it', async () => {
    const { prepareSubmit, release } = deferredPrepare();
    const { onSubmit } = await mount({ prepareSubmit });
    act(() => latest!.setText('typed'));

    act(() => latest!.submitText());
    expect(onSubmit).not.toHaveBeenCalled();
    expect(latest!.submitPreparing).toBe(true);

    await act(async () => {
      latest!.insertText(' dictated');
      release();
    });
    expect(prepareSubmit).toHaveBeenCalledOnce();
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(onSubmit.mock.calls[0][0]).toBe('typed dictated');
    expect(latest!.submitPreparing).toBe(false);
    expect(latest!.getText()).toBe('');
  });

  // 【補足】Enter キーでの送信も同様に準備完了を待つ。
  it('Enter waits for prepareSubmit before submitting', async () => {
    const { prepareSubmit, release } = deferredPrepare();
    const { onSubmit } = await mount({ prepareSubmit });
    act(() => latest!.setText('typed'));

    act(() => pressEnter());
    expect(onSubmit).not.toHaveBeenCalled();
    expect(latest!.submitPreparing).toBe(true);

    await act(async () => {
      latest!.insertText(' dictated');
      release();
    });
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(onSubmit.mock.calls[0][0]).toBe('typed dictated');
  });

  // 【補足】準備中に送信操作を繰り返しても（ボタン 2 回 + Enter）、prepareSubmit も onSubmit も 1 回だけ。
  it('drops reentrant submits while preparation is in flight', async () => {
    const { prepareSubmit, release } = deferredPrepare();
    const { onSubmit } = await mount({ prepareSubmit });
    act(() => latest!.setText('once'));

    act(() => latest!.submitText());
    act(() => latest!.submitText());
    act(() => pressEnter());
    await act(async () => {
      release();
    });
    expect(prepareSubmit).toHaveBeenCalledOnce();
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(onSubmit.mock.calls[0][0]).toBe('once');
  });

  // 【補足】準備中にセッションが切り替わったら送信を取り消す（別セッションの下書きを送らない）。
  it('cancels the submit when the session switches during preparation', async () => {
    const { prepareSubmit, release } = deferredPrepare();
    // The incoming draft must have content: an empty one would be rejected
    // by the submit itself, letting a missing identity guard pass unnoticed.
    // 切り替え先の下書きには中身が必要。空だと送信処理自体が拒否するため、
    // 同一性ガード（identity guard）が欠けていても気づかずテストが通ってしまう。
    localStorage.setItem(getSessionDraftKey('session-b'), 'draft b');
    const { onSubmit, switchSession } = await mount({
      prepareSubmit,
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/a',
    });
    act(() => latest!.setText('draft a'));

    act(() => latest!.submitText());
    switchSession('session-b', '/workspace/b');
    expect(latest!.getText()).toBe('draft b');
    await act(async () => {
      release();
    });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  // 【補足】準備中にアンマウントされたら送信を取り消す。
  it('cancels the submit when the composer unmounts during preparation', async () => {
    const { prepareSubmit, release } = deferredPrepare();
    const { onSubmit } = await mount({ prepareSubmit });
    act(() => latest!.setText('draft'));

    act(() => latest!.submitText());
    act(() => root?.unmount());
    root = null;
    await act(async () => {
      release();
    });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  // 【補足】prepareSubmit が無い通常の送信では、フォローアップ提案のスラッシュコマンド（"/clear"）も
  // 通常の送信経路で送られる。
  it('keeps a desktop slash followup on the normal submit path', async () => {
    const { onSubmit } = await mount({
      followupState: {
        isVisible: true,
        shownAt: 0,
        suggestion: '/clear',
      },
    });

    act(() => latest!.submitText());

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0][0]).toBe('/clear');
  });

  // 【補足】準備中に挿入された文字があれば、フォローアップ提案を使うかどうかを再判定する。
  // 押下時は本文が空（提案を送る状況）でも、準備後に 'dictated' が入ったので本文の方を送る。
  it('recomputes the follow-up completion after preparation inserts text', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { onSubmit } = await mount({
      prepareSubmit: async () => {
        await gate;
        latest!.insertText('dictated');
      },
      followupState: {
        isVisible: true,
        shownAt: 0,
        suggestion: 'suggested prompt',
      },
    });

    act(() => pressEnter());
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => {
      release();
    });
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(onSubmit.mock.calls[0][0]).toBe('dictated');
  });

  // 【補足】セッション無し（新規タスク）同士でワークスペースだけが変わった場合も送信を取り消す。
  it('cancels the submit when the workspace switches without a session', async () => {
    const { prepareSubmit, release } = deferredPrepare();
    // Both drafts are session-less: only the workspace-derived identity
    // fields change, so a sessionId-only guard would let this submit through.
    // どちらの下書きもセッションを持たず、変わるのはワークスペース由来の識別フィールドだけ。
    // sessionId だけを見るガードでは、この送信を通してしまう。
    localStorage.setItem(getPendingTaskDraftKey('/workspace/b'), 'draft b');
    const { onSubmit, switchSession } = await mount({
      prepareSubmit,
      atWorkspaceCwd: '/workspace/a',
    });
    act(() => latest!.setText('draft a'));

    act(() => latest!.submitText());
    switchSession(undefined, '/workspace/b');
    expect(latest!.getText()).toBe('draft b');
    await act(async () => {
      release();
    });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  // 【補足】Enter で始めた送信も、準備中のセッション切替で取り消される。
  it('cancels an Enter submit when the session switches during preparation', async () => {
    const { prepareSubmit, release } = deferredPrepare();
    localStorage.setItem(getSessionDraftKey('session-b'), 'draft b');
    const { onSubmit, switchSession } = await mount({
      prepareSubmit,
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/a',
    });
    act(() => latest!.setText('draft a'));

    act(() => pressEnter());
    switchSession('session-b', '/workspace/b');
    expect(latest!.getText()).toBe('draft b');
    await act(async () => {
      release();
    });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  // 【補足】Enter で送信→準備中にアンマウントしても、送信せず、未処理の Promise 拒否（unhandledRejection）
  // も起こさないこと。process.on('unhandledRejection') で Node.js 全体の未処理拒否を収集して検証する。
  it('does not submit or throw when an Enter submit unmounts during preparation', async () => {
    const { prepareSubmit, release } = deferredPrepare();
    const { onSubmit } = await mount({ prepareSubmit });
    act(() => latest!.setText('draft'));

    // After unmount the view ref is null: without the Enter-path guards the
    // continuation throws on the dead view instead of submitting, so the
    // witness is "no unhandled rejection", not just "no submit".
    // アンマウント後は viewRef が null になる。Enter 経路のガードが無いと、継続処理が破棄済みの view に
    // 触れて送信の代わりに例外を投げるため、判定基準は「送信されない」だけでなく
    // 「未処理の reject が起きない」ことにしている。
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      act(() => pressEnter());
      act(() => root?.unmount());
      root = null;
      await act(async () => {
        release();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(onSubmit).not.toHaveBeenCalled();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  // 【補足】prepareSubmit（finalizer）が無ければ送信は同期的に即完了し、準備中状態にもならない。
  it('keeps submits synchronous and never preparing without a finalizer', async () => {
    const { onSubmit } = await mount();
    act(() => latest!.setText('typed'));

    act(() => latest!.submitText());
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(onSubmit.mock.calls[0][0]).toBe('typed');
    expect(latest!.submitPreparing).toBe(false);
  });

  // 【補足】submitDisabled で送信が禁止されているときは、finalizer を起動する前に Enter を拒否する
  // （prepareSubmit を呼ばない＝音声入力を止めない、入力も残す）。
  it('refuses a guarded Enter submit before arming the finalizer', async () => {
    const prepareSubmit = vi.fn(async () => {});
    const { onSubmit } = await mount({ prepareSubmit, submitDisabled: true });
    act(() => latest!.setText('typed'));

    act(() => pressEnter());
    expect(prepareSubmit).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(latest!.submitPreparing).toBe(false);
    expect(latest!.getText()).toBe('typed');
  });

  // 【補足】submitText でも同様に、finalizer 起動前に拒否する。
  it('refuses a guarded submitText before arming the finalizer', async () => {
    const prepareSubmit = vi.fn(async () => {});
    const { onSubmit } = await mount({ prepareSubmit, submitDisabled: true });
    act(() => latest!.setText('typed'));

    act(() => latest!.submitText());
    expect(prepareSubmit).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(latest!.submitPreparing).toBe(false);
    expect(latest!.getText()).toBe('typed');
  });

  // 【補足】準備中（フラッシュ処理中）に履歴検索からプログラム的な送信が来ても、それは破棄し、
  // 元の送信だけが準備完了後に 1 回行われる。
  it('drops a programmatic submit landing inside the finalization window', async () => {
    localStorage.setItem(
      getPromptHistoryStorageKey(),
      JSON.stringify(['earlier prompt']),
    );
    const { prepareSubmit, release } = deferredPrepare();
    const { onSubmit } = await mount({ prepareSubmit });
    act(() => latest!.setText('typed'));

    act(() => latest!.submitText());
    expect(latest!.submitPreparing).toBe(true);
    // History-search Enter submits programmatically while the flush is in
    // flight; it must be dropped, not race the flush continuation.
    // 履歴検索の Enter は、フラッシュ処理の実行中にプログラムから送信を行う。それは捨てなければならず、
    // フラッシュ後の継続処理と競合させてはならない。
    act(() => latest!.searchState.openHistorySearch());
    act(() => latest!.searchState.submitSearchMatch('earlier prompt'));
    expect(onSubmit).not.toHaveBeenCalled();

    await act(async () => {
      release();
    });
    expect(onSubmit).toHaveBeenCalledOnce();
  });

  // 【補足】prepareSubmit が reject（例外）した場合は送信を取り消し、準備中状態を解除して入力を残す。
  // 未処理の Promise 拒否にもしない。
  it('cancels the submit without an unhandled rejection when prepareSubmit rejects', async () => {
    const prepareSubmit = vi.fn(async () => {
      throw new Error('prepare failed');
    });
    const { onSubmit } = await mount({ prepareSubmit });
    act(() => latest!.setText('typed'));

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      await act(async () => {
        latest!.submitText();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(onSubmit).not.toHaveBeenCalled();
      expect(latest!.submitPreparing).toBe(false);
      expect(latest!.getText()).toBe('typed');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
