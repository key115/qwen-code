// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import {
  useComposerCore,
  type ComposerSubmitCommit,
  type UseComposerCoreOptions,
  type UseComposerCoreReturn,
} from './useComposerCore';
import type { WebShellComposerInput } from '../customization';
import type { CommandInfo } from '../adapters/types';
import type { SkillInfo } from '../completions/slashCompletion';
import { TOUCH_COMPOSER_QUERY } from './useIsTouchComposer';
import { ArrowKeyHistoryContext } from '../WebShellContexts';
import { createFakeIndexedDB } from '../test/fake-indexeddb';
import { getComposerDraftSession } from './composer-draft-session';

// 【補足】このファイルの役割: useComposerCore.ts の「モバイル（タッチ端末）用 textarea
// バックエンド」を検証するテスト。Web Shell の入力欄は、デスクトップでは CodeMirror
// エディタ、タッチ端末では iOS/Android のソフトキーボードと相性の良い素の <textarea>
// （制御コンポーネント: value と onChange を React が管理する）で動く。
// 主な検証対象:
// - バックエンドの切り替え（タッチ判定、?composer=codemirror による強制）
// - 送信パイプライン・タグ・テキスト操作 API が textarea でも同じように動くこと
// - 貼り付け（画像・巨大テキストの「折りたたみ」）、展開エディタ（expanded textarea）
// - 下書きの保存（localStorage の 'qwen-web-shell-session-draft:<セッションID>'）と、
//   添付ファイルの保存（偽の IndexedDB）、履歴呼び出し後の保存再開
// - タッチ用の編集キー行（↑↓→ と '/' のボタン）でのカーソル移動・履歴呼び出し
// - スラッシュコマンドの補完メニュー（slashMenu）
// 【補足】テスト全体の土台: mockTouchDevice() でタッチ端末を模擬 → mount() で Harness を
// 描画 → latest（フックの最新の戻り値）経由で操作・検証する。

// 【補足】act() 使用時の警告を抑える React のテスト環境フラグ。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】タッチ端末の模擬で書き換えるグローバルを、afterEach で元に戻すために保存する。
const originalMatchMedia = window.matchMedia;
const originalMaxTouchPoints = Object.getOwnPropertyDescriptor(
  Navigator.prototype,
  'maxTouchPoints',
);
let container: HTMLDivElement | null = null;
let root: Root | null = null;
let latest: UseComposerCoreReturn | null = null;

// 【補足】タッチ端末を模擬する。matchMedia(TOUCH_COMPOSER_QUERY) を true にし、
// navigator.maxTouchPoints を 5 にすると、useIsTouchComposer が textarea バックエンドを選ぶ。
function mockTouchDevice() {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === TOUCH_COMPOSER_QUERY,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  })) as unknown as typeof window.matchMedia;
  Object.defineProperty(navigator, 'maxTouchPoints', {
    value: 5,
    configurable: true,
  });
}

// 【補足】フックを呼び、実アプリ（ChatEditor）と同じ形で描画するテスト用コンポーネント。
// props はほぼそのまま useComposerCore のオプションへ渡す。expanded が true なら
// 「展開エディタ（全画面で編集するダイアログ）」用の 2 つ目の textarea も描画する。
// 履歴検索中（searchMode）は検索用 input も描画する。
function Harness({
  composerInput,
  composerInputVersion,
  onSubmit,
  prepareSubmit,
  onInputTextChange,
  commands = [],
  skills = [],
  allowEmptySlashMenu,
  disabled,
  dialogOpen,
  sessionId,
  atWorkspaceCwd,
  expanded = false,
  shellModeEnabled,
  persistFileReferences,
  attachmentsEnabled,
  followupState,
  onAcceptFollowup,
}: {
  composerInput?: WebShellComposerInput;
  composerInputVersion?: number;
  onSubmit: ReturnType<typeof vi.fn>;
  prepareSubmit?: UseComposerCoreOptions['prepareSubmit'];
  onInputTextChange?: (text: string) => void;
  commands?: CommandInfo[];
  skills?: SkillInfo[];
  allowEmptySlashMenu?: boolean;
  disabled?: boolean;
  dialogOpen?: boolean;
  sessionId?: string;
  atWorkspaceCwd?: string;
  expanded?: boolean;
  shellModeEnabled?: boolean;
  persistFileReferences?: boolean;
  attachmentsEnabled?: boolean;
  followupState?: UseComposerCoreOptions['followupState'];
  onAcceptFollowup?: UseComposerCoreOptions['onAcceptFollowup'];
}) {
  const composer = useComposerCore({
    onSubmit,
    prepareSubmit,
    onInputTextChange,
    commands,
    skills,
    allowEmptySlashMenu,
    disabled,
    dialogOpen,
    editorTheme: {},
    composerInput,
    composerInputVersion,
    sessionId,
    atWorkspaceCwd,
    shellModeEnabled,
    persistFileReferences,
    attachmentsEnabled,
    followupState,
    onAcceptFollowup,
  });
  latest = composer;

  // Mirrors the ChatEditor render seam: the mobile backend renders a plain
  // controlled textarea at the single mount point, desktop keeps the
  // CodeMirror container div.
  // ChatEditor の描画の継ぎ目（render seam）を再現している: モバイルのバックエンドは
  // 唯一のマウント位置に素の制御 textarea を描画し、デスクトップは CodeMirror の
  // コンテナ div を維持する。
  return (
    <div {...composer.imageTransferHandlers} data-web-shell-composer-surface>
      {composer.mobileComposer ? (
        <textarea
          ref={composer.mobileComposer.textareaRef}
          value={composer.mobileComposer.value}
          onChange={composer.mobileComposer.onChange}
          onBlur={composer.mobileComposer.onBlur}
          onSelect={(event) => {
            composer.resetVerticalColumn();
            composer.mobileComposer?.onSelect?.(event);
          }}
          onKeyDown={composer.mobileComposer.onKeyDown}
          placeholder={composer.mobileComposer.placeholder}
          data-web-shell-composer-editor
        />
      ) : (
        <div ref={composer.containerRef} data-web-shell-composer-editor />
      )}
      {expanded && composer.mobileComposer && (
        <textarea
          ref={composer.mobileComposer.expandedTextareaRef}
          value={composer.mobileComposer.value}
          onChange={composer.mobileComposer.onChange}
          onBlur={composer.mobileComposer.onBlur}
          onSelect={() => composer.resetVerticalColumn()}
          onPasteCapture={composer.imageTransferHandlers.onPasteCapture}
          data-expanded
        />
      )}
      {composer.searchState.searchMode && (
        <input ref={composer.searchState.searchInputRef} data-history-search />
      )}
    </div>
  );
}

// 【補足】Harness を描画し、途中で props を変えて再描画するための操作関数群を返す。
// 内部の current* 変数が「現在の props」で、各操作関数はそれを書き換えてから render() する。
// - setArrowKeyHistoryEnabled: 矢印キーによる履歴呼び出しの有効/無効（Context で供給）
// - setComposerInput: ホストから入力欄へ文字列を流し込む（version を増やして変化を通知）
// - updateProps: コマンド/スキル一覧や disabled・dialogOpen の変更
// - setExpanded: 展開エディタの開閉
// - switchSession: セッション/ワークスペース/添付可否の切り替え（別セッションなら
//   follow-up 提案も消す）
async function mount({
  composerInput,
  onSubmit = vi.fn(),
  prepareSubmit,
  onInputTextChange,
  commands = [],
  skills = [],
  allowEmptySlashMenu,
  disabled,
  dialogOpen,
  sessionId,
  atWorkspaceCwd,
  expanded = false,
  shellModeEnabled,
  arrowKeyHistoryEnabled,
  persistFileReferences,
  attachmentsEnabled,
  followupState,
  onAcceptFollowup,
}: {
  composerInput?: WebShellComposerInput;
  onSubmit?: ReturnType<typeof vi.fn>;
  prepareSubmit?: UseComposerCoreOptions['prepareSubmit'];
  onInputTextChange?: (text: string) => void;
  commands?: CommandInfo[];
  skills?: SkillInfo[];
  allowEmptySlashMenu?: boolean;
  disabled?: boolean;
  dialogOpen?: boolean;
  sessionId?: string;
  atWorkspaceCwd?: string;
  expanded?: boolean;
  shellModeEnabled?: boolean;
  arrowKeyHistoryEnabled?: boolean;
  persistFileReferences?: boolean;
  attachmentsEnabled?: boolean;
  followupState?: UseComposerCoreOptions['followupState'];
  onAcceptFollowup?: UseComposerCoreOptions['onAcceptFollowup'];
} = {}) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  let currentSessionId = sessionId;
  let currentWorkspaceCwd = atWorkspaceCwd;
  let currentAttachmentsEnabled = attachmentsEnabled;
  let currentCommands = commands;
  let currentSkills = skills;
  let currentAllowEmptySlashMenu = allowEmptySlashMenu;
  let currentDisabled = disabled;
  let currentDialogOpen = dialogOpen;
  let currentComposerInput = composerInput;
  let currentComposerInputVersion = composerInput ? 1 : 0;
  let currentExpanded = expanded;
  let currentArrowKeyHistoryEnabled = arrowKeyHistoryEnabled;
  let currentFollowupState = followupState;
  const render = () => {
    const content = (
      <WebShellPortalRootContext.Provider value={null}>
        <I18nProvider language="en">
          <Harness
            composerInput={currentComposerInput}
            composerInputVersion={
              currentComposerInput ? currentComposerInputVersion : undefined
            }
            onSubmit={onSubmit}
            prepareSubmit={prepareSubmit}
            onInputTextChange={onInputTextChange}
            commands={currentCommands}
            skills={currentSkills}
            allowEmptySlashMenu={currentAllowEmptySlashMenu}
            disabled={currentDisabled}
            dialogOpen={currentDialogOpen}
            sessionId={currentSessionId}
            atWorkspaceCwd={currentWorkspaceCwd}
            expanded={currentExpanded}
            shellModeEnabled={shellModeEnabled}
            persistFileReferences={persistFileReferences}
            attachmentsEnabled={currentAttachmentsEnabled}
            followupState={currentFollowupState}
            onAcceptFollowup={onAcceptFollowup}
          />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>
    );
    root!.render(
      currentArrowKeyHistoryEnabled === undefined ? (
        content
      ) : (
        <ArrowKeyHistoryContext.Provider
          value={{ enabled: currentArrowKeyHistoryEnabled }}
        >
          {content}
        </ArrowKeyHistoryContext.Provider>
      ),
    );
  };
  await act(async () => {
    render();
  });
  return {
    onSubmit,
    setArrowKeyHistoryEnabled(next: boolean | undefined) {
      currentArrowKeyHistoryEnabled = next;
      act(() => render());
    },
    setComposerInput(next: WebShellComposerInput) {
      currentComposerInput = next;
      currentComposerInputVersion += 1;
      act(() => render());
    },
    updateProps(next: {
      commands?: CommandInfo[];
      skills?: SkillInfo[];
      allowEmptySlashMenu?: boolean;
      disabled?: boolean;
      dialogOpen?: boolean;
    }) {
      if (next.commands !== undefined) currentCommands = next.commands;
      if (next.skills !== undefined) currentSkills = next.skills;
      if (next.allowEmptySlashMenu !== undefined) {
        currentAllowEmptySlashMenu = next.allowEmptySlashMenu;
      }
      if (next.disabled !== undefined) currentDisabled = next.disabled;
      if (next.dialogOpen !== undefined) currentDialogOpen = next.dialogOpen;
      act(() => render());
    },
    setExpanded(next: boolean) {
      currentExpanded = next;
      act(() => render());
    },
    switchSession(
      nextSessionId: string | undefined,
      nextWorkspaceCwd: string | undefined,
      nextAttachmentsEnabled = currentAttachmentsEnabled,
    ) {
      if (nextSessionId !== currentSessionId) {
        currentFollowupState = undefined;
      }
      currentSessionId = nextSessionId;
      currentWorkspaceCwd = nextWorkspaceCwd;
      currentAttachmentsEnabled = nextAttachmentsEnabled;
      act(() => render());
    },
  };
}

// 【補足】セッションごとの下書きが保存される localStorage のキー。
function getSessionDraftKey(sessionId: string): string {
  return `qwen-web-shell-session-draft:${encodeURIComponent(sessionId)}`;
}

// 【補足】ユーザーが textarea に入力したのと同じく onChange を呼ぶ（全文を text に置き換え）。
function typeText(text: string) {
  act(() => {
    latest!.mobileComposer!.onChange({
      target: { value: text },
    } as React.ChangeEvent<HTMLTextAreaElement>);
  });
}

// 【補足】同じセッションの下書きを複数の入力欄で共有する仕組み（getComposerDraftSession）の検証。
// デスクトップ側で本文中に埋め込まれていたファイル参照（インラインタグ '@notes'）は、
// textarea ではインライン表示できないので、タッチ端末の入力欄が下書きに参加すると
// 上部タグへ引き上げ（hoist）られ、本文からはその文字列が除かれる。共有下書きが
// 更新されても同様に追従すること。
it('hoists live desktop references when a touch composer joins the draft', async () => {
  mockTouchDevice();
  const tag = {
    id: 'file:notes',
    kind: 'file' as const,
    value: 'notes',
    serialized: '@notes',
  };
  const shared = getComposerDraftSession(
    getSessionDraftKey('desktop'),
    {
      text: 'read @notes',
      inlineTags: [{ start: 5, end: 11, tag }],
      tags: [],
      inputAnnotations: [],
    },
    null,
  );
  const leave = shared.subscribe(() => {});
  try {
    await mount({ sessionId: 'desktop', persistFileReferences: true });
    expect(latest!.getText()).toBe('read ');
    expect(latest!.composerTags).toEqual([tag]);
    act(() => shared.setContent({ ...shared.content, text: 'edit @notes' }));
    expect(latest!.getText()).toBe('edit ');
    expect(latest!.composerTags).toEqual([tag]);
  } finally {
    leave();
  }
});

// 【補足】各テスト後に、描画・localStorage の履歴/下書き・グローバルの差し替え・URL・
// モックをすべて元に戻し、テスト間の干渉を防ぐ。
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  localStorage.removeItem('qwen-web-shell-history');
  localStorage.removeItem('qwen-web-shell-command-history');
  for (let index = localStorage.length - 1; index >= 0; index--) {
    const key = localStorage.key(index);
    if (
      key?.startsWith('qwen-web-shell-history:') ||
      key?.startsWith('qwen-web-shell-command-history:') ||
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
  window.matchMedia = originalMatchMedia;
  if (originalMaxTouchPoints) {
    Object.defineProperty(
      Navigator.prototype,
      'maxTouchPoints',
      originalMaxTouchPoints,
    );
  } else {
    delete (navigator as unknown as Record<string, unknown>)['maxTouchPoints'];
  }
  window.history.replaceState({}, '', '/');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('useComposerCore mobile textarea backend', () => {
  // 【補足】タッチ端末では textarea が描画され、CodeMirror（.cm-editor）は生成されない。
  it('activates on touch devices: textarea renders, CodeMirror never mounts', async () => {
    mockTouchDevice();
    await mount();
    expect(latest!.mobileComposer).not.toBeNull();
    expect(container!.querySelector('textarea')).not.toBeNull();
    expect(document.querySelector('.cm-editor')).toBeNull();
  });

  // 【補足】AI の follow-up 提案がスラッシュコマンド（例: '/clear'）の場合の扱い。
  // コマンドは副作用が大きいので、送信ボタン 1 回目は入力欄に補完するだけで送信せず、
  // 2 回目で初めて送信する（ユーザーが内容を確認できるようにする）。普通の文章の提案は
  // 1 回の送信で補完と送信をまとめて行う（fast path）。
  describe('slash command authorization', () => {
    // 【補足】空の入力欄で送信 → onAcceptFollowup('tab') で '/clear' を補完するだけ。2 回目で送信。
    it('first Send fills an empty slash suggestion without submitting', async () => {
      mockTouchDevice();
      const onSubmit = vi.fn();
      const onAcceptFollowup = vi.fn(() => {
        act(() => latest!.insertText('/clear'));
      });
      await mount({
        sessionId: 'command-empty',
        onSubmit,
        onAcceptFollowup,
        followupState: {
          suggestion: '/clear',
          isVisible: true,
          shownAt: 0,
        },
      });

      await act(async () => latest!.submitText());

      expect(onSubmit).not.toHaveBeenCalled();
      expect(onAcceptFollowup).toHaveBeenCalledWith('tab');
      expect(latest!.mobileComposer!.value).toBe('/clear');
      await act(async () => latest!.submitText());
      expect(onSubmit).toHaveBeenCalledOnce();
      expect(onSubmit.mock.calls[0][0]).toBe('/clear');
    });

    // 【補足】'/cl' と途中まで入力した状態でも、補完は追記ではなく '/clear' への置き換えになる。
    it('replaces a slash-prefix draft rather than appending the completion', async () => {
      mockTouchDevice();
      const onSubmit = vi.fn();
      const onAcceptFollowup = vi.fn(() => {
        act(() => latest!.insertText('/clear'));
      });
      await mount({
        sessionId: 'command-prefix',
        onSubmit,
        onAcceptFollowup,
        followupState: {
          suggestion: '/clear',
          isVisible: true,
          shownAt: 0,
        },
      });
      typeText('/cl');
      const textarea = container!.querySelector('textarea')!;
      textarea.focus();
      textarea.setSelectionRange(3, 3);

      await act(async () => latest!.submitText());

      expect(latest!.mobileComposer!.value).toBe('/clear');
      expect(textarea.value).toBe('/clear');
      expect(onSubmit).not.toHaveBeenCalled();
      expect(onAcceptFollowup).toHaveBeenCalledWith('tab');
      await act(async () => latest!.submitText());
      expect(onSubmit).toHaveBeenCalledOnce();
      expect(onSubmit.mock.calls[0][0]).toBe('/clear');
    });

    // 【補足】提案と完全一致する '/clear' を自分で打った場合は、補完を挟まずそのまま送信する。
    it('does not turn an exactly typed slash command into another accept', async () => {
      mockTouchDevice();
      const onSubmit = vi.fn();
      const onAcceptFollowup = vi.fn();
      await mount({
        sessionId: 'command-exact',
        onSubmit,
        onAcceptFollowup,
        followupState: {
          suggestion: '/clear',
          isVisible: true,
          shownAt: 0,
        },
      });
      typeText('/clear');

      await act(async () => latest!.submitText());

      expect(onSubmit).toHaveBeenCalledOnce();
      expect(onSubmit.mock.calls[0][0]).toBe('/clear');
      expect(onAcceptFollowup).not.toHaveBeenCalledWith('tab');
    });

    it('keeps ordinary prose completion on the one-Send fast path', async () => {
      mockTouchDevice();
      const onSubmit = vi.fn();
      await mount({
        sessionId: 'command-prose',
        onSubmit,
        followupState: {
          suggestion: 'run the tests',
          isVisible: true,
          shownAt: 0,
        },
      });
      typeText('run');

      await act(async () => latest!.submitText());

      expect(onSubmit).toHaveBeenCalledOnce();
      expect(onSubmit.mock.calls[0][0]).toBe('run the tests');
    });

    // 【補足】セッション A で補完した '/clear' の「確認済み」状態は、セッション B に持ち越さない。
    it('does not carry a suggested command acceptance across sessions', async () => {
      mockTouchDevice();
      const onSubmit = vi.fn();
      const onAcceptFollowup = vi.fn(() => {
        act(() => latest!.insertText('/clear'));
      });
      const controller = await mount({
        sessionId: 'command-session-a',
        onSubmit,
        onAcceptFollowup,
        followupState: {
          suggestion: '/clear',
          isVisible: true,
          shownAt: 0,
        },
      });
      await act(async () => latest!.submitText());
      expect(onSubmit).not.toHaveBeenCalled();

      controller.switchSession('command-session-b', '/workspace/b');

      expect(latest!.mobileComposer!.value).toBe('');
      expect(onSubmit).not.toHaveBeenCalled();
      await act(async () => latest!.submitText());
      expect(onSubmit).not.toHaveBeenCalled();
      expect(onAcceptFollowup).toHaveBeenCalledTimes(1);
    });
  });

  // 【補足】ファイル参照タグのメタデータ（managedFile: 選択時点のファイル内容。BOM や CRLF も
  // そのまま）が、pagehide（ページ離脱）での下書き保存 → 再マウントによる復元を経ても失われず、
  // 送信時の入力注釈（inputAnnotations）に載ること。
  it('keeps selected-file metadata through a mobile draft remount', async () => {
    mockTouchDevice();
    const tag = {
      id: 'file:a',
      kind: 'file' as const,
      value: 'a.ts',
      serialized: '@a.ts',
      metadata: {
        managedFile: { text: '\uFEFForiginal\r\nbytes', source: 'session-a' },
      },
    };
    await mount({ sessionId: 'session-a', persistFileReferences: true });
    typeText('explain');
    act(() => latest!.addTags([tag], { placement: 'inline' }));
    act(() => window.dispatchEvent(new Event('pagehide')));
    act(() => root!.unmount());
    root = null;
    container?.remove();
    container = null;
    const { onSubmit } = await mount({
      sessionId: 'session-a',
      persistFileReferences: true,
    });
    expect(latest!.composerTags).toEqual([tag]);
    act(() => latest!.submitText());
    expect(onSubmit.mock.calls[0]?.[4]).toMatchObject({
      inputAnnotations: [
        expect.objectContaining({
          reference: expect.objectContaining({ metadata: tag.metadata }),
        }),
      ],
    });
  });

  // 【補足】ファイル参照入りの下書きは '\0qwen-file-draft:1:' + JSON という形式で保存される。
  // それを復元した後に上部タグを追加しても、復元したインラインタグのスナップショット
  // （メタデータ）が保たれ、両方が送信されること。
  it('keeps restored inline snapshots when mobile adds another top file', async () => {
    mockTouchDevice();
    const inline = {
      id: 'file:inline',
      kind: 'file',
      serialized: '@inline.ts',
      metadata: { managedFile: { text: 'inline selected bytes' } },
    };
    localStorage.setItem(
      getSessionDraftKey('session-a'),
      '\0qwen-file-draft:1:' +
        JSON.stringify({
          text: '@inline.ts explain',
          inlineTags: [{ start: 0, end: 10, tag: inline }],
          tags: [],
        }),
    );
    const { onSubmit } = await mount({
      sessionId: 'session-a',
      persistFileReferences: true,
    });
    act(() =>
      latest!.addTags(
        [
          {
            id: 'file:top',
            kind: 'file',
            serialized: '@top.ts',
            metadata: { managedFile: { text: 'top selected bytes' } },
          },
        ],
        { placement: 'top' },
      ),
    );
    act(() => latest!.submitText());
    expect(onSubmit.mock.calls[0]?.[4]).toMatchObject({
      inputAnnotations: expect.arrayContaining([
        expect.objectContaining({
          reference: expect.objectContaining({
            id: 'file:inline',
            metadata: inline.metadata,
          }),
        }),
        expect.objectContaining({
          reference: expect.objectContaining({ id: 'file:top' }),
        }),
      ]),
    });
  });

  // 【補足】タッチ端末でなければ従来どおり CodeMirror を使い、mobileComposer は null。
  it('stays off on non-touch devices: CodeMirror mounts, mobileComposer is null', async () => {
    await mount();
    expect(latest!.mobileComposer).toBeNull();
    expect(container!.querySelector('textarea')).toBeNull();
    expect(document.querySelector('.cm-editor')).not.toBeNull();
  });

  // 【補足】URL に ?composer=codemirror があれば、タッチ端末でも CodeMirror を強制する
  // （不具合時の逃げ道 = escape hatch）。
  it('respects the ?composer=codemirror escape hatch on touch devices', async () => {
    mockTouchDevice();
    window.history.replaceState({}, '', '/?composer=codemirror');
    await mount();
    expect(latest!.mobileComposer).toBeNull();
    expect(document.querySelector('.cm-editor')).not.toBeNull();
  });

  // 【補足】入力に応じて hasContent（送信ボタンの有効化などに使う）と onInputTextChange が更新される。
  it('drives hasContent and onInputTextChange from typing', async () => {
    mockTouchDevice();
    const onInputTextChange = vi.fn();
    await mount({ onInputTextChange });
    expect(latest!.hasContent).toBe(false);
    typeText('hello');
    expect(latest!.mobileComposer!.value).toBe('hello');
    expect(latest!.hasContent).toBe(true);
    expect(onInputTextChange).toHaveBeenCalledWith('hello');
    typeText('');
    expect(latest!.hasContent).toBe(false);
  });

  // 【補足】textarea の高さ上限（CSS の max-height 等）を getComputedStyle で読むのは初回だけ。
  // 入力のたびに読むとレイアウト再計算が走り、モバイルで入力が重くなるため。
  it('reads the textarea height cap once instead of on every input', async () => {
    mockTouchDevice();
    const getComputedStyle = window.getComputedStyle.bind(window);
    let textareaStyleReads = 0;
    const styleSpy = vi
      .spyOn(window, 'getComputedStyle')
      .mockImplementation((element, pseudoElement) => {
        if (element instanceof HTMLTextAreaElement) {
          textareaStyleReads += 1;
        }
        return getComputedStyle(element, pseudoElement);
      });

    await mount();
    const initialStyleReads = textareaStyleReads;
    typeText('one');
    typeText('one two');
    typeText('one two three');

    expect(textareaStyleReads).toBe(initialStyleReads);
    styleSpy.mockRestore();
  });

  // 【補足】以下しばらくは、デスクトップと共通の送信処理・API が textarea でも同じ結果になることの確認。
  it('submits through the shared pipeline and clears the draft', async () => {
    mockTouchDevice();
    const { onSubmit } = await mount();
    typeText('hello world');
    act(() => latest!.submitText());
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0][0]).toBe('hello world');
    expect(latest!.mobileComposer!.value).toBe('');
    expect(latest!.hasContent).toBe(false);
  });

  // 【補足】'!ls' のようなシェル接頭辞付きの文字列は加工せず渡す（解釈は App 側の責務）。
  it('passes shell-prefixed text through unchanged for App-level handling', async () => {
    mockTouchDevice();
    const { onSubmit } = await mount();
    typeText('!ls');
    act(() => latest!.submitText());
    expect(onSubmit.mock.calls[0][0]).toBe('!ls');
  });

  it('includes top tags in the submission and clears them after commit', async () => {
    mockTouchDevice();
    const { onSubmit } = await mount();
    act(() => latest!.addTags([{ id: 'orders', value: 'orders' }]));
    expect(latest!.hasInput()).toBe(true);
    act(() => latest!.submitText());
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(latest!.composerTags).toHaveLength(0);
  });

  // 【補足】textarea はインラインのチップを表示できないので、インライン指定のタグは上部に置かれる。
  it('falls back to the top placement for inline tags', async () => {
    mockTouchDevice();
    await mount();
    act(() =>
      latest!.addTags([{ id: 'file', value: 'a.ts' }], { placement: 'inline' }),
    );
    expect(latest!.composerTags.map((tag) => tag.id)).toContain('file');
  });

  // 【補足】setText / insertText / replaceEditorText / clear などのテキスト操作 API が、
  // textarea の値とカーソル位置へ正しく反映される。カーソル位置の復元はタイマー後に行われる
  // ため、20ms 待ってから selectionStart を確認している。
  it('maps text methods onto the textarea state', async () => {
    mockTouchDevice();
    await mount();
    act(() => latest!.setText('abc'));
    expect(latest!.mobileComposer!.value).toBe('abc');
    expect(latest!.getText()).toBe('abc');

    act(() => latest!.insertText('xyz', { mode: 'replace' }));
    expect(latest!.mobileComposer!.value).toBe('xyz');

    act(() => latest!.replaceEditorText('helloworld'));
    const textarea = container!.querySelector('textarea')!;
    textarea.selectionStart = 5;
    textarea.selectionEnd = 5;
    act(() => latest!.insertText(' '));
    expect(latest!.mobileComposer!.value).toBe('hello world');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(textarea.selectionStart).toBe(6);
    expect(textarea.selectionEnd).toBe(6);

    act(() => latest!.clear());
    expect(latest!.mobileComposer!.value).toBe('');
    expect(latest!.hasInput()).toBe(false);
  });

  // 【補足】ホストから渡された composerInput の text が初期の下書きになる。submit: true なら自動送信。
  it('seeds the draft from composerInput', async () => {
    mockTouchDevice();
    await mount({ composerInput: { text: 'seeded' } });
    expect(latest!.mobileComposer!.value).toBe('seeded');
    expect(latest!.hasContent).toBe(true);
  });

  it('auto-submits from composerInput and clears the draft', async () => {
    mockTouchDevice();
    const onSubmit = vi.fn();
    await mount({
      composerInput: { text: 'seeded go', submit: true },
      onSubmit,
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0][0]).toBe('seeded go');
    expect(latest!.mobileComposer!.value).toBe('');
  });

  // 【補足】履歴検索（Ctrl+R 相当のパネル）を開くと、過去の送信内容が候補に出る。
  it('opens history search with the current draft', async () => {
    mockTouchDevice();
    await mount();
    typeText('first message');
    act(() => latest!.submitText());
    typeText('draft');
    act(() => latest!.searchState.openHistorySearch());
    expect(latest!.searchState.searchMode).toBe(true);
    expect(latest!.searchState.searchMatches).toContain('first message');
  });

  it('recalls submitted slash commands through history search', async () => {
    // The touch textarea has no slash completion menu, so the history panel
    // is the only touch path that can recall a submitted slash command.
    // タッチ用 textarea にはスラッシュ補完メニューが無いので、送信済みのスラッシュコマンドを
    // 呼び戻せるタッチ端末の経路は履歴パネルだけである。
    mockTouchDevice();
    await mount();
    typeText('/theme dark');
    act(() => latest!.submitText());
    act(() => latest!.searchState.openHistorySearch());
    expect(latest!.searchState.searchMode).toBe(true);
    expect(latest!.searchState.searchMatches).toContain('/theme dark');
  });

  // 【補足】フォーカス用のタイマーが検索 input の描画より先に走っても、描画後に確実に
  // フォーカスされること（偽タイマーで順序を再現）。
  it('focuses history search when timers run before the input mounts', async () => {
    mockTouchDevice();
    await mount();
    vi.useFakeTimers();
    try {
      await act(async () => {
        latest!.searchState.openHistorySearch();
        vi.runOnlyPendingTimers();
        expect(container!.querySelector('[data-history-search]')).toBeNull();
      });
      const search = container!.querySelector('[data-history-search]');
      expect(search).not.toBeNull();
      expect(document.activeElement).toBe(search);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】履歴検索で選んだ候補をそのまま送信でき、送信後は検索を閉じて入力欄も空になる。
  it('submits a selected history-search match through the pipeline', async () => {
    mockTouchDevice();
    const { onSubmit } = await mount();
    typeText('first message');
    act(() => latest!.submitText());
    onSubmit.mockClear();

    act(() => latest!.searchState.openHistorySearch());
    expect(latest!.searchState.searchMatches).toContain('first message');
    act(() => latest!.searchState.submitSearchMatch('first message'));

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0][0]).toBe('first message');
    expect(latest!.searchState.searchMode).toBe(false);
    expect(latest!.mobileComposer!.value).toBe('');
  });

  it('notifies onInputTextChange on programmatic draft changes', async () => {
    // The CodeMirror updateListener fires for programmatic dispatches too;
    // the textarea backend must match, or parent trackers go stale after
    // setText / history restore / post-submit clear.
    // CodeMirror の updateListener はプログラムからの変更（dispatch）でも発火する。
    // textarea バックエンドもそれに合わせないと、setText・履歴からの復元・送信後のクリアの後に
    // 親コンポーネント側の入力内容の追跡が古いままになってしまう。
    mockTouchDevice();
    const onInputTextChange = vi.fn();
    await mount({ onInputTextChange });
    act(() => latest!.setText('seeded'));
    expect(onInputTextChange).toHaveBeenLastCalledWith('seeded');
    act(() => latest!.submitText());
    expect(onInputTextChange).toHaveBeenLastCalledWith('');
  });

  it('suppresses programmatic mount focus on the CodeMirror path for touch devices', async () => {
    // With ?composer=codemirror a touch device still gets CodeMirror, but the
    // non-gesture mount focus must stay suppressed: on iOS it claims
    // document.activeElement without opening the keyboard, and later taps may
    // no longer fire a fresh focus event.
    // ?composer=codemirror ならタッチ端末でも CodeMirror になるが、ユーザー操作によらない
    // マウント時のフォーカスは抑止したままにしなければならない。iOS では、キーボードを
    // 開かないまま document.activeElement を奪い、その後のタップで新たな focus イベントが
    // 発生しなくなることがあるため。
    mockTouchDevice();
    window.history.replaceState({}, '', '/?composer=codemirror');
    await mount();
    const content = document.querySelector('.cm-content');
    expect(content).not.toBeNull();
    expect(document.activeElement).not.toBe(content);
  });

  // 【補足】デスクトップでは従来どおりマウント時に入力欄へフォーカスする。
  it('keeps the programmatic mount focus on desktop', async () => {
    await mount();
    const content = document.querySelector('.cm-content');
    expect(content).not.toBeNull();
    expect(document.activeElement).toBe(content);
  });

  it.each([
    { expanded: false, draft: '' },
    { expanded: true, draft: '' },
    { expanded: false, draft: '/fork ' },
    { expanded: true, draft: '/fork ' },
  ])(
    // 【補足】画像ファイルと画像 URL 文字列を同時に含む貼り付け（ブラウザで画像をコピーした場合）。
    // 下書きが空なら画像として取り込み（既定動作を止める）、'/fork ' などコマンド入力中なら
    // 画像は取り込まず、ネイティブの貼り付けに任せる。展開エディタでも同じ。
    // $expanded / $draft は it.each のオブジェクトの値をテスト名へ埋め込む書式。
    'handles image source URLs in the touch composer (expanded: $expanded, draft: $draft)',
    async ({ expanded, draft }) => {
      mockTouchDevice();
      await mount({ expanded });
      act(() => latest!.setText(draft));
      const image = new File(['png'], 'image.png', { type: 'image/png' });
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', {
        value: {
          files: [image],
          items: [],
          types: ['Files', 'text/plain'],
          getData: () => 'https://example.com/image.png',
        },
      });
      act(() =>
        container!
          .querySelector(expanded ? '[data-expanded]' : 'textarea')!
          .dispatchEvent(event),
      );
      await vi.waitFor(async () => {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(latest!.pendingImageBatchCount).toBe(0);
      });
      expect(event.defaultPrevented).toBe(draft === '');
      expect(latest!.pastedImages).toHaveLength(draft ? 0 : 1);
      expect(latest!.mobileComposer!.value).toBe(draft);
    },
  );

  // 【補足】画像だけの貼り付けは pastedImages に取り込む。テキストと画像が混在する貼り付け
  // （例: PowerPoint からのコピー）はテキストとして扱い、ネイティブの貼り付けに任せる。
  it('collects image-only paste and lets mixed text/image paste natively', async () => {
    mockTouchDevice();
    await mount();
    const preventDefault = vi.fn();
    const imageItem = {
      kind: 'file',
      type: 'image/png',
      getAsFile: () =>
        new File([new Uint8Array([137, 80, 78, 71])], 'x.png', {
          type: 'image/png',
        }),
    };
    const imageEvent = new Event('paste', {
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(imageEvent, 'clipboardData', {
      value: {
        files: [],
        items: [imageItem],
        types: ['Files'],
        getData: () => '',
      },
    });
    await act(async () => {
      imageEvent.preventDefault = preventDefault;
      container!.querySelector('textarea')!.dispatchEvent(imageEvent);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(preventDefault).toHaveBeenCalled();
    expect(latest!.pastedImages).toHaveLength(1);
    expect(latest!.pastedImages[0].media_type).toBe('image/png');

    const textPreventDefault = vi.fn();
    const textEvent = new Event('paste', {
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(textEvent, 'clipboardData', {
      value: {
        files: [],
        items: [
          imageItem,
          { kind: 'string', type: 'text/plain', getAsFile: () => null },
        ],
        types: ['Files', 'text/plain'],
        getData: (type: string) => (type === 'text/plain' ? 'PPT 文字' : ''),
      },
    });
    act(() => {
      textEvent.preventDefault = textPreventDefault;
      container!.querySelector('textarea')!.dispatchEvent(textEvent);
    });
    expect(textPreventDefault).not.toHaveBeenCalled();
    expect(latest!.pastedImages).toHaveLength(1);
    expect(latest!.pendingImageBatchCount).toBe(0);
  });

  it.each([
    { draft: 'old draft', from: 0, to: 9, text: 'x'.repeat(8000) },
    { draft: '', from: 0, to: 0, text: '!echo ' + 'x'.repeat(8000) },
    { draft: '', from: 0, to: 0, text: '/fork ' + 'x'.repeat(8000) },
    { draft: '/fork ', from: 6, to: 6, text: 'x'.repeat(8000) },
    { draft: '/clear', from: 0, to: 0, text: 'x'.repeat(8000) },
    { draft: '/fork do something', from: 0, to: 0, text: 'x'.repeat(8000) },
    { draft: '!echo hi', from: 0, to: 0, text: 'x'.repeat(8000) },
  ])(
    // 【補足】8000 文字の長文でも、選択範囲の置き換えや、コマンド（'!'・'/'）の引数としての
    // 貼り付けはファイルへ「折りたたみ」せず、textarea にそのまま貼る（コマンドの引数が
    // 添付ファイルに化けると意味が変わってしまうため）。
    'leaves replacement and command pastes to the textarea: $draft',
    async ({ draft, from, to, text }) => {
      mockTouchDevice();
      await mount();
      act(() => latest!.setText(draft));
      const textarea = container!.querySelector('textarea')!;
      textarea.setSelectionRange(from, to);
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', {
        value: { getData: () => text },
      });
      act(() => textarea.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
      expect(latest!.pastedFiles).toEqual([]);
    },
  );

  // 【補足】巨大なテキスト（250 行）の貼り付けは本文に入れず、先頭数語を名前にした .txt の
  // 添付ファイル（pastedFiles）として「折りたたむ」。入力欄が巨大化して操作不能になるのを防ぐ。
  it('folds an oversized paste in the touch textarea', async () => {
    mockTouchDevice();
    await mount();
    const preventDefault = vi.fn();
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
      event.preventDefault = preventDefault;
      container!.querySelector('textarea')!.dispatchEvent(event);
    });

    expect(preventDefault).toHaveBeenCalled();
    expect(latest!.mobileComposer!.value).toBe('');
    expect(latest!.pastedFiles).toHaveLength(1);
    expect(latest!.pastedFiles[0].name).toBe('line line line line line….txt');
    expect(latest!.pastedFiles[0].text).toBe(text);
  });

  // 【補足】展開エディタにフォーカスがあるときの insertText（音声入力など）は、通常の
  // textarea の選択範囲ではなく展開エディタのカーソル位置に挿入し、挿入後のカーソル位置と
  // フォーカスも展開エディタ側で復元する。
  it('inserts into the expanded caret and restores its caret without replacing the collapsed selection', async () => {
    mockTouchDevice();
    await mount({ expanded: true });
    typeText('hello world');
    const collapsed = container!.querySelector<HTMLTextAreaElement>(
      '[data-web-shell-composer-editor]',
    )!;
    const expanded =
      container!.querySelector<HTMLTextAreaElement>('[data-expanded]')!;
    act(() => {
      collapsed.setSelectionRange(3, 5);
      expanded.focus();
      expanded.setSelectionRange(11, 11);
      latest!.insertText(' dictated words ');
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(expanded.value).toBe('hello world dictated words ');
    expect(document.activeElement).toBe(expanded);
    expect([expanded.selectionStart, expanded.selectionEnd]).toEqual([27, 27]);
    act(() => {
      expanded.setSelectionRange(0, 5);
      latest!.insertText('Hi');
      latest!.focus();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(expanded.value).toBe('Hi world dictated words ');
    expect([expanded.selectionStart, expanded.selectionEnd]).toEqual([2, 2]);
    expect(document.activeElement).toBe(expanded);
  });

  // 【補足】長文貼り付けを「置き換えなので折りたたまない」とする判定は、貼り付け先である
  // 展開エディタの選択範囲で行う。また 2 つの textarea があっても折りたたみは 1 回だけ。
  it('uses the expanded selection for long paste exemptions and folds only once', async () => {
    mockTouchDevice();
    await mount({ expanded: true });
    typeText('draft');
    const expanded =
      container!.querySelector<HTMLTextAreaElement>('[data-expanded]')!;
    const collapsed = container!.querySelector<HTMLTextAreaElement>(
      '[data-web-shell-composer-editor]',
    )!;
    const paste = () => {
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', {
        value: {
          files: [],
          items: [],
          types: ['text/plain'],
          getData: () => 'line\n'.repeat(250),
        },
      });
      act(() => expanded.dispatchEvent(event));
      return event;
    };
    expanded.setSelectionRange(0, 5);
    collapsed.setSelectionRange(0, 0);
    expect(paste().defaultPrevented).toBe(false);
    expect(latest!.pastedFiles).toHaveLength(0);
    expanded.setSelectionRange(0, 0);
    collapsed.setSelectionRange(0, 5);
    expect(paste().defaultPrevented).toBe(true);
    expect(latest!.pastedFiles).toHaveLength(1);
    expect(expanded.value).toBe('draft');
  });

  // 【補足】折りたたんだ添付を expandPastedText() で本文に戻せる。
  it('moves a folded paste into the touch textarea on request', async () => {
    mockTouchDevice();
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
      container!.querySelector('textarea')!.dispatchEvent(event);
    });
    expect(latest!.pastedFiles).toHaveLength(1);

    act(() => latest!.expandPastedText(0));

    // The touch backend inserts the text as a plain controlled-value write and
    // has no undo step of its own (see the design doc's Risks).
    // タッチ用バックエンドは、テキストを素の制御値の書き込みとして挿入するだけで、
    // 独自の undo（元に戻す）ステップを持たない（設計ドキュメントの「リスク」を参照）。
    expect(latest!.pastedFiles).toEqual([]);
    expect(latest!.mobileComposer!.value).toBe(text);
  });

  // 【補足】以下の「履歴呼び出し後の下書き保存」系テストの前提: 履歴から過去の入力を呼び出して
  // 表示している間は、それを下書きとして保存しない（保存済みの本当の下書きを上書きしないため）。
  // このテストは、その状態でセッションを切り替えても元の下書き 'my draft' が残ることを確認する。
  // focusout（フォーカスが外れる）イベントで下書きが即時保存される。
  it('keeps the stored draft when a history recall is followed by a session switch', async () => {
    mockTouchDevice();
    const mounted = await mount({ sessionId: 'session-a' });
    typeText('older saved input');
    act(() => latest!.submitText());
    typeText('my draft');
    act(() => {
      container!
        .querySelector('textarea')!
        .dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(localStorage.getItem(getSessionDraftKey('session-a'))).toBe(
      'my draft',
    );

    act(() => latest!.searchState.openHistorySearch());
    act(() => latest!.searchState.restoreSearchMatch!('older saved input'));
    act(() => latest!.searchState.closeSearch(false));
    expect(latest!.mobileComposer!.value).toBe('older saved input');

    mounted.switchSession('session-b', undefined);
    expect(localStorage.getItem(getSessionDraftKey('session-a'))).toBe(
      'my draft',
    );

    mounted.switchSession('session-a', undefined);
    expect(latest!.mobileComposer!.value).toBe('my draft');
  });

  // 【補足】履歴呼び出し後でも、ユーザーが実際に編集したら下書き保存を再開（re-arm）する。
  // 以下 4 つは、編集の経路（プログラムからの insertText / setText / composerInput /
  // シェル送信の拒否による復元）ごとに同じことを確認する。
  it('re-arms draft persistence when a genuine edit follows a history recall', async () => {
    mockTouchDevice();
    await mount({ sessionId: 'session-a' });
    typeText('older saved input');
    act(() => latest!.submitText());
    typeText('my draft');
    act(() => {
      container!
        .querySelector('textarea')!
        .dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(localStorage.getItem(getSessionDraftKey('session-a'))).toBe(
      'my draft',
    );

    act(() => latest!.searchState.openHistorySearch());
    act(() => latest!.searchState.restoreSearchMatch!('older saved input'));
    // Close before editing: saveCurrentDraft also refuses while searchMode
    // is set, so an open panel would mask the history-browse flag clear.
    // 編集前にパネルを閉じる: saveCurrentDraft は searchMode 中も保存を拒否するので、
    // パネルが開いたままだと「履歴閲覧中フラグが解除されたか」が隠れて検証できない。
    act(() => latest!.searchState.closeSearch(false));

    typeText('my draft edited');
    act(() => {
      container!
        .querySelector('textarea')!
        .dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(localStorage.getItem(getSessionDraftKey('session-a'))).toBe(
      'my draft edited',
    );
  });

  it('re-arms draft persistence when a programmatic insert follows a history recall', async () => {
    mockTouchDevice();
    const mounted = await mount({ sessionId: 'session-a' });
    typeText('older saved input');
    act(() => latest!.submitText());
    typeText('my draft');
    act(() => {
      container!
        .querySelector('textarea')!
        .dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(localStorage.getItem(getSessionDraftKey('session-a'))).toBe(
      'my draft',
    );

    act(() => latest!.searchState.openHistorySearch());
    act(() => latest!.searchState.restoreSearchMatch!('older saved input'));
    act(() => latest!.searchState.closeSearch(false));

    // No soft-keyboard keystroke: voice, skill and followup inserts reach
    // setMobileText through insertText and must re-arm persistence too.
    // ソフトキーボードのキー入力ではない: 音声入力・スキル・follow-up の挿入は insertText
    // 経由で setMobileText に到達するので、これらでも下書き保存を再開しなければならない。
    const textarea = container!.querySelector('textarea')!;
    textarea.selectionStart = textarea.value.length;
    textarea.selectionEnd = textarea.value.length;
    act(() => latest!.insertText('/skill '));
    expect(latest!.mobileComposer!.value).toBe('older saved input/skill ');
    act(() => {
      textarea.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(localStorage.getItem(getSessionDraftKey('session-a'))).toBe(
      'older saved input/skill ',
    );

    mounted.switchSession('session-b', undefined);
    expect(localStorage.getItem(getSessionDraftKey('session-a'))).toBe(
      'older saved input/skill ',
    );
  });

  it('re-arms draft persistence when a programmatic setText follows a history recall', async () => {
    mockTouchDevice();
    await mount({ sessionId: 'session-a' });
    typeText('older saved input');
    act(() => latest!.submitText());
    typeText('my draft');
    act(() => {
      container!
        .querySelector('textarea')!
        .dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(localStorage.getItem(getSessionDraftKey('session-a'))).toBe(
      'my draft',
    );

    act(() => latest!.searchState.openHistorySearch());
    act(() => latest!.searchState.restoreSearchMatch!('older saved input'));
    act(() => latest!.searchState.closeSearch(false));

    act(() => latest!.setText('composed by command'));
    act(() => {
      container!
        .querySelector('textarea')!
        .dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(localStorage.getItem(getSessionDraftKey('session-a'))).toBe(
      'composed by command',
    );
  });

  it('re-arms draft persistence when a seeded composerInput follows a history recall', async () => {
    mockTouchDevice();
    const mounted = await mount({ sessionId: 'session-a' });
    typeText('older saved input');
    act(() => latest!.submitText());
    typeText('my draft');
    act(() => {
      container!
        .querySelector('textarea')!
        .dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(localStorage.getItem(getSessionDraftKey('session-a'))).toBe(
      'my draft',
    );

    act(() => latest!.searchState.openHistorySearch());
    act(() => latest!.searchState.restoreSearchMatch!('older saved input'));
    act(() => latest!.searchState.closeSearch(false));

    mounted.setComposerInput({ text: 'seeded command text' });
    expect(latest!.mobileComposer!.value).toBe('seeded command text');
    act(() => {
      container!
        .querySelector('textarea')!
        .dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(localStorage.getItem(getSessionDraftKey('session-a'))).toBe(
      'seeded command text',
    );
  });

  // 【補足】onSubmit が false（送信拒否）を返すと、送ろうとした履歴項目 'ls -la' が入力欄に
  // 戻される。この復元も「編集」とみなして下書き保存を再開する。
  it('re-arms draft persistence when a rejected shell submit restores the entry', async () => {
    mockTouchDevice();
    localStorage.setItem(
      'qwen-web-shell-command-history',
      JSON.stringify(['ls -la']),
    );
    const onSubmit = vi.fn(() => false);
    await mount({ sessionId: 'session-a', shellModeEnabled: true, onSubmit });
    typeText('my draft');
    act(() => {
      container!
        .querySelector('textarea')!
        .dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(localStorage.getItem(getSessionDraftKey('session-a'))).toBe(
      'my draft',
    );

    act(() => latest!.setShellMode(true));
    act(() => latest!.searchState.openHistorySearch());
    act(() => latest!.searchState.submitSearchMatch('ls -la'));
    expect(latest!.mobileComposer!.value).toBe('ls -la');
    act(() => {
      container!
        .querySelector('textarea')!
        .dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(localStorage.getItem(getSessionDraftKey('session-a'))).toBe(
      'ls -la',
    );
  });

  // 【補足】下書きは入力後しばらく待ってまとめて保存（debounce）されるが、フォーカスが外れたら
  // タイマーを待たず即保存する。モバイルではアプリ切り替えで突然ページが止まることがあるため。
  it('saves the draft immediately on blur before the debounce timer fires', async () => {
    mockTouchDevice();
    vi.useFakeTimers();
    await mount({
      sessionId: 'mobile-session',
      atWorkspaceCwd: '/workspace/mobile',
    });
    typeText('mobile draft text');
    expect(
      localStorage.getItem(getSessionDraftKey('mobile-session')),
    ).toBeNull();

    act(() => {
      container!
        .querySelector('textarea')!
        .dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(localStorage.getItem(getSessionDraftKey('mobile-session'))).toBe(
      'mobile draft text',
    );
    vi.useRealTimers();
  });
});

// 【補足】下書きの添付ファイル（画像・ファイル）の保存/復元。添付は容量が大きいので
// localStorage ではなく IndexedDB（ブラウザ内のデータベース）の 'attachments' ストアに、
// 下書きキーごとに保存される。テストでは createFakeIndexedDB() の偽物で中身を直接確認する。
describe('mobile composer draft attachment restore', () => {
  // 【補足】セッション未作成のまま送信し（onSubmit が false = 受理は後で確定）、送信処理中に
  // 新しいセッション 'created-session' が割り当てられて下書きが移行（migrate）されるケース。
  // 受理確定（call[3]()）の前に、セッション切替・新規待ち・アンマウント・本文編集などが起きても、
  // 1) ユーザーが新しく書いた下書きがある場合（'text' / 'edit before allocation'）は、
  //    その本文と添付を created-session に残す
  // 2) それ以外は、送信済みの内容なので下書きと添付を消す
  // ことを確認する。call は onSubmit の引数（[text, images, files, commitAccepted, metadata]）。
  it.each([
    'switch',
    'new pending',
    'unmount',
    'text',
    'edit before allocation',
  ])('handles migrated mobile draft acceptance after %s', async (action) => {
    mockTouchDevice();
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    const tick = async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    const onSubmit = vi.fn(() => false);
    const mounted = await mount({
      onSubmit,
      atWorkspaceCwd: '/work',
      persistFileReferences: true,
    });
    await tick();
    const image = { data: 'mobile migration-X', media_type: 'image/png' };
    typeText('submitted draft');
    act(() => {
      latest!.handle.restoreImages([image]);
      latest!.submitText();
    });
    const call = onSubmit.mock.calls[0] as unknown as [
      string,
      unknown,
      unknown,
      ComposerSubmitCommit,
      import('./useComposerCore').ComposerSubmitMetadata,
    ];
    const editedBefore = action === 'edit before allocation';
    if (editedBefore) typeText('new unsent draft');
    await call[4].retainDraftDuringSessionCreation!(async (allocated) => {
      allocated('created-session');
      mounted.switchSession('created-session', '/work');
      await tick();
      expect(call[4].isCurrentDraft!({ allowSessionAssignment: true })).toBe(
        !editedBefore,
      );
      if (action === 'text') typeText('new unsent draft');
      if (action === 'unmount') act(() => root!.unmount());
      else
        mounted.switchSession(
          action === 'new pending' ? undefined : 'session-b',
          '/work',
        );
      act(() => call[3]());
      await tick();
    });
    const keepDraft = editedBefore || action === 'text';
    expect(
      fake.stores
        .get('attachments')
        ?.get(getSessionDraftKey('created-session')),
    ).toEqual(keepDraft ? { images: [image], files: [] } : undefined);
    if (action === 'unmount') {
      container!.remove();
      await mount({ sessionId: 'created-session', atWorkspaceCwd: '/work' });
    } else mounted.switchSession('created-session', '/work');
    await tick();
    expect(latest!.getText()).toBe(keepDraft ? 'new unsent draft' : '');
    expect(latest!.pastedImages).toEqual(keepDraft ? [image] : []);
  });

  // 【補足】同じセッションを表示する複数の入力欄（メイン画面と分割ペイン）は、本文・添付・
  // クリアを共有し、別セッション（other）の入力欄には影響しないこと。
  it('shares text, attachments and clear between mobile views of the same session', async () => {
    mockTouchDevice();
    vi.stubGlobal('indexedDB', createFakeIndexedDB().factory);
    const views = {} as Record<
      'main' | 'pane' | 'other',
      UseComposerCoreReturn
    >;
    function Composer({ slot }: { slot: keyof typeof views }) {
      const composer = useComposerCore({
        sessionId: slot === 'other' ? 'session-b' : 'session-a',
        commands: [],
        onSubmit: vi.fn(),
        editorTheme: {},
      });
      views[slot] = composer;
      const mobile = composer.mobileComposer!;
      return (
        <textarea
          ref={mobile.textareaRef}
          value={mobile.value}
          onChange={mobile.onChange}
        />
      );
    }
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <Composer slot="main" />
          <Composer slot="pane" />
          <Composer slot="other" />
        </I18nProvider>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const otherImage = { data: 'other-mobile', media_type: 'image/png' };
    act(() => {
      views.other.setText('other draft');
      views.other.handle.restoreImages([otherImage]);
    });
    const image = { data: 'shared-mobile', media_type: 'image/png' };
    act(() => {
      views.main.setText('shared text');
      views.main.handle.restoreImages([image]);
    });
    expect(views.pane.mobileComposer?.value).toBe('shared text');
    expect(views.pane.pastedImages).toEqual([image]);
    expect(views.other.getText()).toBe('other draft');
    expect(views.other.pastedImages).toEqual([otherImage]);
    act(() => views.pane.setText('updated in pane'));
    expect(views.main.getText()).toBe('updated in pane');
    act(() => views.pane.handle.clear());
    expect(views.main.getText()).toBe('');
    expect(views.main.pastedImages).toEqual([]);
    expect(views.other.getText()).toBe('other draft');
    expect(views.other.pastedImages).toEqual([otherImage]);
  });

  it.each(['attachment', 'text'])(
    // 【補足】送信後（受理確定前）にアンマウント → 再マウントした新しい入力欄でユーザーが
    // 編集し、その後に古いインスタンスの受理が確定した場合、新しい下書きを消さないこと。
    'preserves a newer remounted draft when the old mobile instance accepts (%s edit)',
    async (edit) => {
      mockTouchDevice();
      const fake = createFakeIndexedDB();
      vi.stubGlobal('indexedDB', fake.factory);
      const tick = async () => {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
      };
      let commit: ComposerSubmitCommit | undefined;
      const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
        (_text, _images, _files, accepted) => {
          commit = accepted;
          return false;
        },
      );
      const x = { data: 'mobile-X', media_type: 'image/png' };
      const y = { data: 'mobile-Y', media_type: 'image/png' };
      await mount({ sessionId: 'a', onSubmit });
      await tick();
      typeText('same text');
      act(() => {
        latest!.handle.restoreImages([x]);
        latest!.submitText();
      });
      act(() => root!.unmount());
      container!.remove();
      await mount({ sessionId: 'a' });
      await tick();
      if (edit === 'text') typeText('new unsent text');
      else act(() => latest!.handle.restoreImages([y]));
      await tick();
      expect(localStorage.getItem(getSessionDraftKey('a'))).toBe('same text');
      act(() => commit!());
      await tick();
      expect(localStorage.getItem(getSessionDraftKey('a'))).toBe('same text');
      expect(
        fake.stores.get('attachments')?.get(getSessionDraftKey('a')),
      ).toEqual({
        images: edit === 'text' ? [x] : [x, y],
        files: [],
      });
      act(() => root!.unmount());
      container!.remove();
      await mount({ sessionId: 'a' });
      await tick();
      expect(latest!.getText()).toBe(
        edit === 'text' ? 'new unsent text' : 'same text',
      );
      expect(latest!.pastedImages).toEqual(edit === 'text' ? [x] : [x, y]);
    },
  );

  // 【補足】同じ下書きのまま添付機能が無効になったら添付を破棄し、再度有効にしても復活しない。
  it('clears attachments when capability changes on the same mobile draft', async () => {
    mockTouchDevice();
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    const mounted = await mount({ sessionId: 'a', attachmentsEnabled: true });
    act(() =>
      latest!.handle.restoreImages([
        { data: 'mobile', media_type: 'image/png' },
      ]),
    );
    mounted.switchSession('a', undefined, false);
    expect(latest!.pastedImages).toEqual([]);
    mounted.switchSession('a', undefined, true);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(fake.stores.get('attachments')?.has(getSessionDraftKey('a'))).toBe(
      false,
    );
    expect(latest!.pastedImages).toEqual([]);
  });

  // 【補足】セッション切り替えと添付機能の無効化が同時に起きても、切り替え元（a）の保存済み
  // 添付は消さず、a に戻ったときに復元されること。
  it('preserves the outgoing mobile archive during an atomic capability switch', async () => {
    mockTouchDevice();
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    fake.db.createObjectStore('attachments');
    const file = { name: 'A.txt', media_type: 'text/plain', text: 'A file' };
    fake.db.seed('attachments', getSessionDraftKey('a'), {
      images: [],
      files: [file],
    });
    const mounted = await mount({ sessionId: 'a', attachmentsEnabled: true });
    const tick = async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    await tick();
    mounted.switchSession('b', '/work/b', false);
    await tick();
    mounted.switchSession('a', undefined, true);
    await tick();
    expect(latest!.pastedFiles).toEqual([file]);
    expect(
      fake.stores.get('attachments')?.get(getSessionDraftKey('a')),
    ).toEqual({ images: [], files: [file] });
  });

  it.each(['send', 'metadata', 'switch', 'edit', 'unmount'])(
    // 【補足】ホストからの自動送信（composerInput.submit）が、保存済み添付の読み込み完了を
    // 待っている間に何かが起きた場合（deferGets で IndexedDB の読み込みを保留して再現）。
    // そのまま送信（send）・メタデータだけの変化（metadata）なら添付付きで送信して保存を消し、
    // セッション切替・ユーザーの編集・アンマウントなら送信を取りやめる。
    'handles waiting host input after %s',
    async (action) => {
      mockTouchDevice();
      const fake = createFakeIndexedDB({ deferGets: true });
      vi.stubGlobal('indexedDB', fake.factory);
      fake.db.createObjectStore('attachments');
      const image = { data: 'mobile archived image', media_type: 'image/png' };
      fake.db.seed('attachments', getSessionDraftKey('a'), {
        images: [image],
        files: [],
      });
      const onSubmit = vi.fn();
      const mounted = await mount({
        sessionId: 'a',
        composerInput: { text: 'mobile host prompt', submit: true },
        onSubmit,
      });
      const tick = async () => {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
        });
      };
      await tick();
      expect(latest!.mobileComposer).not.toBeNull();
      expect(onSubmit).not.toHaveBeenCalled();
      expect(latest!.canSubmit).toBe(false);
      if (action === 'switch') mounted.switchSession('b', undefined);
      else if (action === 'metadata') mounted.switchSession('a', '/work');
      else if (action === 'edit') typeText('new user mobile text');
      else if (action === 'unmount') act(() => root?.unmount());
      await tick();
      fake.releaseLoads();
      await tick();
      if (action === 'send' || action === 'metadata') {
        expect(onSubmit).toHaveBeenCalledTimes(1);
        expect(onSubmit.mock.calls[0].slice(0, 2)).toEqual([
          'mobile host prompt',
          [image],
        ]);
        expect(
          fake.stores.get('attachments')?.has(getSessionDraftKey('a')),
        ).toBe(false);
      } else {
        expect(onSubmit).not.toHaveBeenCalled();
        if (action === 'edit') {
          expect(latest!.getText()).toBe('new user mobile text');
          expect(latest!.pastedImages).toEqual([image]);
        }
      }
    },
  );
});

// 【補足】prepareSubmit は送信直前にホストが非同期の準備（例: 音声入力の確定待ち）を
// 行うためのフック。その Promise が解決するまで送信を待つ。
describe('mobile composer prepareSubmit gate', () => {
  // 【補足】準備中（submitPreparing）に挿入された文字列も含めて送信される。
  it('waits for prepareSubmit and sends text inserted during it', async () => {
    mockTouchDevice();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prepareSubmit = vi.fn(() => gate);
    const { onSubmit } = await mount({ prepareSubmit });
    typeText('typed');

    act(() => latest!.submitText());
    expect(onSubmit).not.toHaveBeenCalled();
    expect(latest!.submitPreparing).toBe(true);

    await act(async () => {
      latest!.insertText(' dictated');
      release();
    });
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(onSubmit.mock.calls[0][0]).toBe('typed dictated');
    expect(latest!.getText()).toBe('');
  });

  it('does not submit the mobile draft after unmount during preparation', async () => {
    mockTouchDevice();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { onSubmit } = await mount({ prepareSubmit: () => gate });
    typeText('mobile draft');

    act(() => latest!.submitText());
    act(() => root?.unmount());
    root = null;
    await act(async () => {
      release();
    });
    // The textarea draft outlives the view ref on mobile, so only the
    // mounted guard can stop this submit.
    // モバイルでは textarea の下書きがビューの ref より長生きするので、この送信を止められるのは
    // マウント状態のガードだけである。
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

// 【補足】タッチ端末で入力欄の上に表示される編集キー行（↑ ↓ → '/' のボタン）の挙動。
// pressEditingKey('up' | 'down' | 'right' | 'slash') で押したことにする。
// 多くのテストは computeCaretTarget()（useComposerCore.test.ts で単体テスト済み）が
// 実際の textarea と結び付いて動くことの確認。
describe('touch editing-row keys', () => {
  function textarea() {
    return container!.querySelector('textarea')!;
  }

  it('steps whole graphemes and keeps emoji intact when inserting slash', async () => {
    mockTouchDevice();
    await mount();
    typeText('A😀B');
    textarea().setSelectionRange(1, 1);
    act(() => latest!.pressEditingKey('right'));
    expect(textarea().selectionStart).toBe(3);
    act(() => latest!.pressEditingKey('slash'));
    expect(latest!.mobileComposer!.value).toBe('A😀/B');
  });

  // 【補足】→ キーは follow-up 提案の受け入れにも使われるが、本文が提案と完全一致していれば
  // 受け入れ済みなので、普通にカーソルを 1 文字進める。
  it('moves the caret on an exact-match draft instead of re-accepting', async () => {
    mockTouchDevice();
    const onAcceptFollowup = vi.fn();
    await mount({
      followupState: { suggestion: 'continue', isVisible: true, shownAt: 0 },
      onAcceptFollowup,
    });
    typeText('continue');
    textarea().setSelectionRange(3, 3);
    act(() => latest!.pressEditingKey('right'));
    expect(textarea().selectionStart).toBe(4);
    expect(latest!.mobileComposer!.value).toBe('continue');
    expect(onAcceptFollowup).not.toHaveBeenCalled();
  });

  // 【補足】本文が提案の途中（'cont'）なら → キーで提案 'continue' を受け入れ、カーソルを末尾へ。
  it('still accepts a typed prefix through the right key', async () => {
    mockTouchDevice();
    const onAcceptFollowup = vi.fn();
    await mount({
      followupState: { suggestion: 'continue', isVisible: true, shownAt: 0 },
      onAcceptFollowup,
    });
    typeText('cont');
    textarea().setSelectionRange(4, 4);
    act(() => latest!.pressEditingKey('right'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(latest!.mobileComposer!.value).toBe('continue');
    expect(textarea().selectionStart).toBe(8);
    expect(onAcceptFollowup).toHaveBeenCalledWith('right', {
      skipOnAccept: true,
    });
  });

  // 【補足】後ろ向き選択では、動く端（start 側）から上下移動する。
  it('moves from the active end of a backward selection', async () => {
    mockTouchDevice();
    await mount();
    typeText('aa\nbbb\ncc');
    const el = textarea();
    el.setSelectionRange(1, 5, 'backward');
    act(() => latest!.pressEditingKey('up'));
    expect([el.selectionStart, el.selectionEnd]).toEqual([0, 0]);

    el.setSelectionRange(1, 5, 'backward');
    el.dispatchEvent(new Event('select', { bubbles: true }));
    act(() => latest!.pressEditingKey('down'));
    expect([el.selectionStart, el.selectionEnd]).toEqual([4, 4]);
  });

  // 【補足】IME（日本語入力などの変換）中は編集キーを無視する。変換中にカーソルや本文を
  // 動かすと、確定前の文字が壊れるため。
  it('does nothing while an IME composition is active', async () => {
    mockTouchDevice();
    await mount();
    typeText('abcd');
    textarea().setSelectionRange(2, 2);
    act(() => latest!.setComposing(true));
    act(() => {
      latest!.pressEditingKey('up');
      latest!.pressEditingKey('right');
      latest!.pressEditingKey('slash');
    });
    expect(latest!.mobileComposer!.value).toBe('abcd');
    expect(textarea().selectionStart).toBe(2);
    act(() => latest!.setComposing(false));
    act(() => latest!.pressEditingKey('right'));
    expect(textarea().selectionStart).toBe(3);
  });

  // 【補足】展開エディタでユーザーがカーソルを動かした（selectionchange）ら、縦移動用に
  // 保持している希望列（preferred column）をリセットする。
  it('resets the preferred column on selection in the expanded textarea', async () => {
    mockTouchDevice();
    await mount({ expanded: true });
    typeText('aaaa\nbb\ncccc');
    const el = document.querySelector<HTMLTextAreaElement>(
      'textarea[data-expanded]',
    )!;
    el.setSelectionRange(12, 12);
    act(() => latest!.pressEditingKey('up'));
    expect(el.selectionStart).toBe(7);
    el.setSelectionRange(6, 6);
    document.dispatchEvent(new Event('selectionchange'));
    act(() => latest!.pressEditingKey('up'));
    expect(el.selectionStart).toBe(1);
  });

  // 【補足】↑↓ を続けて押す間は希望列を保持し、ユーザーがカーソルを動かしたり本文を
  // 編集したりしたらリセットする。
  it('holds the preferred column across a vertical run until reset', async () => {
    mockTouchDevice();
    await mount();
    const draft = 'aaaa\nbb\ncccc';
    typeText(draft);
    textarea().setSelectionRange(12, 12);
    act(() => latest!.pressEditingKey('up'));
    expect(textarea().selectionStart).toBe(7);
    act(() => latest!.pressEditingKey('up'));
    expect(textarea().selectionStart).toBe(4);
    act(() => latest!.pressEditingKey('down'));
    expect(textarea().selectionStart).toBe(7);
    act(() => latest!.pressEditingKey('down'));
    expect(textarea().selectionStart).toBe(12);

    act(() => latest!.pressEditingKey('up'));
    expect(textarea().selectionStart).toBe(7);
    act(() => {
      textarea().setSelectionRange(10, 10);
      document.dispatchEvent(new Event('selectionchange'));
    });
    act(() => latest!.pressEditingKey('up'));
    act(() => latest!.pressEditingKey('up'));
    expect(textarea().selectionStart).toBe(2);

    act(() => latest!.pressEditingKey('down'));
    typeText(draft);
    textarea().setSelectionRange(7, 7);
    act(() => latest!.pressEditingKey('up'));
    expect(textarea().selectionStart).toBe(2);
  });

  // 【補足】折り返し行の位置は、textarea と同じ幅の非表示の「ミラー要素」に本文を写し、
  // Range.getBoundingClientRect() で各文字の縦位置を測って求める。jsdom にはレイアウト機能が
  // 無いため、getBoundingClientRect をモックして「1 行あたりの文字数」を擬似的に決めている。
  // 幅が変わったら（画面回転など）ミラーの幅も更新し、新しい折り返しで移動すること。
  it('uses the current layout after the textarea width changes', async () => {
    mockTouchDevice();
    await mount();
    typeText('a'.repeat(24));
    const el = textarea();
    el.style.border = '0';
    let width = 300;
    Object.defineProperty(el, 'clientWidth', {
      configurable: true,
      get: () => width,
    });
    const rectSpy = vi
      .spyOn(Range.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: Range) {
        const mirrorWidth = Number.parseInt(
          this.startContainer.parentElement?.style.width ?? '300',
          10,
        );
        // Eight graphemes per row at the first width, three after reflow.
        // 最初の幅では 1 行 8 書記素、幅が変わって再レイアウトした後は 1 行 3 書記素。
        const columns = mirrorWidth > 200 ? 8 : 3;
        return {
          top: Math.floor(this.startOffset / columns) * 10,
        } as DOMRect;
      });
    try {
      el.setSelectionRange(15, 15);
      act(() => latest!.pressEditingKey('down'));
      expect(el.selectionStart).toBe(23);
      width = 150;
      act(() => latest!.pressEditingKey('down'));
      expect(el.selectionStart).toBe(24);
      expect(
        document.querySelector<HTMLElement>('[data-web-shell-caret-mirror]')!
          .style.width,
      ).toBe('150px');
      act(() => {
        el.setSelectionRange(12, 12);
        document.dispatchEvent(new Event('selectionchange'));
      });
      act(() => latest!.pressEditingKey('up'));
      expect(el.selectionStart).toBe(9);
    } finally {
      rectSpy.mockRestore();
    }
  });

  // 【補足】アンマウント時に計測用ミラー要素を DOM から取り除く（DOM のリーク防止）。
  it('discards the measurement mirror when the composer unmounts', async () => {
    mockTouchDevice();
    await mount();
    Object.defineProperty(textarea(), 'clientWidth', {
      value: 300,
      configurable: true,
    });
    act(() => latest!.pressEditingKey('up'));
    const mirrors = () =>
      document.querySelectorAll('[data-web-shell-caret-mirror]').length;
    expect(mirrors()).toBe(1);
    act(() => root?.unmount());
    expect(mirrors()).toBe(0);
    root = null;
  });

  // 【補足】展開エディタを閉じて再度開いても、2 つの textarea の ref が常に現在の要素を指すこと。
  it('keeps both textarea .current views live across expand and detach', async () => {
    mockTouchDevice();
    const composer = await mount({ expanded: true });
    typeText('abc');
    const expanded = () =>
      document.querySelector<HTMLTextAreaElement>('textarea[data-expanded]')!;
    expect(latest!.mobileComposer!.textareaRef.current).toBe(textarea());
    expect(latest!.mobileComposer!.expandedTextareaRef.current).toBe(
      expanded(),
    );
    const first = expanded();
    composer.setExpanded(false);
    expect(latest!.mobileComposer!.expandedTextareaRef.current).toBeNull();
    expect(latest!.mobileComposer!.textareaRef.current).toBe(textarea());
    composer.setExpanded(true);
    const reopened = expanded();
    expect(reopened).not.toBe(first);
    expect(latest!.mobileComposer!.expandedTextareaRef.current).toBe(reopened);
  });

  // 【補足】展開エディタを閉じたら、その textarea 用のミラーも（フック自体はマウントしたまま）破棄する。
  it('drops a detached expanded textarea mirror without unmounting the hook', async () => {
    mockTouchDevice();
    const composer = await mount({ expanded: true });
    typeText('abc\ndef');
    const expandedTextarea = () =>
      document.querySelector<HTMLTextAreaElement>('textarea[data-expanded]')!;
    Object.defineProperty(expandedTextarea(), 'clientWidth', {
      value: 300,
      configurable: true,
    });
    expandedTextarea().setSelectionRange(3, 3);
    act(() => latest!.pressEditingKey('down'));
    const mirrors = () =>
      document.querySelectorAll('[data-web-shell-caret-mirror]').length;
    expect(mirrors()).toBe(1);
    composer.setExpanded(false);
    expect(mirrors()).toBe(0);
    composer.setExpanded(true);
    Object.defineProperty(expandedTextarea(), 'clientWidth', {
      value: 300,
      configurable: true,
    });
    expandedTextarea().setSelectionRange(3, 3);
    act(() => latest!.pressEditingKey('down'));
    expect(mirrors()).toBe(1);
  });

  // 【補足】以下 3 つ: → キーや '/' の挿入など横方向の操作の後は、保持していた希望列を
  // 使わず、現在のカーソル位置から縦移動をやり直す。
  it('recomputes the column after a horizontal move instead of writing it back', async () => {
    mockTouchDevice();
    await mount();
    typeText('abc\ndef');
    textarea().setSelectionRange(1, 1);
    act(() => latest!.pressEditingKey('right'));
    expect(textarea().selectionStart).toBe(2);
    act(() => latest!.pressEditingKey('down'));
    expect(textarea().selectionStart).toBe(6);
  });

  it('restarts vertical navigation from the caret after moving right', async () => {
    mockTouchDevice();
    await mount();
    typeText('abc\ndef\nghi\njkl');
    textarea().setSelectionRange(3, 3);
    act(() => latest!.pressEditingKey('down'));
    expect(textarea().selectionStart).toBe(7);
    act(() => latest!.pressEditingKey('right'));
    expect(textarea().selectionStart).toBe(8);
    act(() => latest!.pressEditingKey('down'));
    expect(textarea().selectionStart).toBe(12);
  });

  it('restarts vertical navigation from the caret after inserting slash', async () => {
    mockTouchDevice();
    await mount();
    typeText('abc\ndef\nghi\njkl');
    textarea().setSelectionRange(3, 3);
    act(() => latest!.pressEditingKey('down'));
    expect(textarea().selectionStart).toBe(7);
    act(() => latest!.pressEditingKey('slash'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(textarea().selectionStart).toBe(8);
    act(() => latest!.pressEditingKey('down'));
    expect(textarea().selectionStart).toBe(12);
  });

  it('resets both vertical coordinates when a draft edit occurs', async () => {
    mockTouchDevice();
    await mount();
    typeText('aaaa\nbb\ncccc');
    // Isolate setText's atomic reset from the separate onSelect jump reset.
    // setText による一括リセットを、別経路である onSelect（カーソルのジャンプ）による
    // リセットから切り離して検証する（そのため resetVerticalColumn をモックで無効化する）。
    const selectReset = vi
      .spyOn(latest!, 'resetVerticalColumn')
      .mockImplementation(() => undefined);
    try {
      textarea().setSelectionRange(12, 12);
      act(() => latest!.pressEditingKey('up'));
      expect(textarea().selectionStart).toBe(7);
      act(() => latest!.pressEditingKey('down'));
      expect(textarea().selectionStart).toBe(12);
      act(() => latest!.setText('aaaa\nbbbbbb\nx'));
      textarea().setSelectionRange(13, 13);
      act(() => latest!.pressEditingKey('up'));
      expect(textarea().selectionStart).toBe(6);
      act(() => latest!.pressEditingKey('down'));
      expect(textarea().selectionStart).toBe(13);
    } finally {
      selectReset.mockRestore();
    }
  });

  // 【補足】ユーザーがタップでカーソルを飛ばしたら、保持していた列をリセットする。
  it('resets the held column when the user jumps the selection', async () => {
    mockTouchDevice();
    await mount();
    typeText('aaaa\nbb\ncccc');
    textarea().setSelectionRange(12, 12);
    act(() => latest!.pressEditingKey('up'));
    expect(textarea().selectionStart).toBe(7);
    act(() => {
      textarea().setSelectionRange(9, 9);
      document.dispatchEvent(new Event('selectionchange'));
    });
    act(() => latest!.pressEditingKey('up'));
    expect(textarea().selectionStart).toBe(6);
  });

  // 【補足】高さ上限のある textarea で ↑ を連打したとき、カーソル行が見える位置まで
  // スクロールが追従すること（行の高さ 25px・表示高さ 300px を模擬して scrollTop を検証）。
  it('scrolls the caret back into the capped scrollport on vertical runs', async () => {
    mockTouchDevice();
    await mount();
    const draft = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n');
    typeText(draft);
    const el = textarea();
    const originalStyle = window.getComputedStyle.bind(window);
    const styleSpy = vi
      .spyOn(window, 'getComputedStyle')
      .mockImplementation((element) =>
        element instanceof HTMLTextAreaElement
          ? ({
              lineHeight: '25px',
              fontSize: '16px',
              paddingTop: '0px',
            } as unknown as CSSStyleDeclaration)
          : originalStyle(element),
      );
    Object.defineProperty(el, 'clientHeight', {
      value: 300,
      configurable: true,
    });
    el.scrollTop = 700;
    el.setSelectionRange(draft.length, draft.length);
    act(() => {
      for (let i = 0; i < 15; i += 1) latest!.pressEditingKey('up');
    });
    expect(el.scrollTop).toBe(600);
    styleSpy.mockRestore();
  });

  // 【補足】以下は ↑↓ キーによる入力履歴の呼び出し。履歴の最下部より下に戻ると、
  // 呼び出し前の未送信の下書きが復元される。
  it('cycles prompt history and restores the unsent draft via touch up/down keys', async () => {
    mockTouchDevice();
    localStorage.setItem(
      'qwen-web-shell-history',
      JSON.stringify(['first prompt', 'second prompt']),
    );
    await mount();

    act(() => latest!.pressEditingKey('up'));
    expect(latest!.mobileComposer!.value).toBe('second prompt');
    act(() => latest!.pressEditingKey('up'));
    expect(latest!.mobileComposer!.value).toBe('first prompt');
    act(() => latest!.pressEditingKey('down'));
    expect(latest!.mobileComposer!.value).toBe('second prompt');
    act(() => latest!.pressEditingKey('down'));
    expect(latest!.mobileComposer!.value).toBe('');

    typeText('unsent draft');
    textarea().setSelectionRange(12, 12);
    act(() => latest!.pressEditingKey('up'));
    expect(latest!.mobileComposer!.value).toBe('second prompt');
    act(() => latest!.pressEditingKey('down'));
    expect(latest!.mobileComposer!.value).toBe('unsent draft');
  });

  // 【補足】履歴を呼び出している間は下書きのタグを外し、下書きに戻るとタグも戻る。
  it('clears draft composer tags on touch recall and restores them with the draft', async () => {
    mockTouchDevice();
    localStorage.setItem(
      'qwen-web-shell-history',
      JSON.stringify(['previous prompt']),
    );
    await mount();
    typeText('draft prompt');
    act(() => latest!.addTags([{ id: 'orders', value: 'orders' }]));
    expect(latest!.composerTags.map((tag) => tag.id)).toEqual(['orders']);

    act(() => latest!.pressEditingKey('up'));
    expect(latest!.mobileComposer!.value).toBe('previous prompt');
    expect(latest!.composerTags).toHaveLength(0);

    act(() => latest!.pressEditingKey('down'));
    expect(latest!.mobileComposer!.value).toBe('draft prompt');
    expect(latest!.composerTags.map((tag) => tag.id)).toEqual(['orders']);
  });

  // 【補足】最初の履歴呼び出しの直前に、未送信の下書きを保存しておく（消失防止）。
  it('saves the unsent draft to storage before the first touch recall', async () => {
    mockTouchDevice();
    localStorage.setItem(
      'qwen-web-shell-history',
      JSON.stringify(['older entry']),
    );
    await mount({ sessionId: 'session-a' });
    typeText('unsent draft');
    expect(localStorage.getItem(getSessionDraftKey('session-a'))).toBeNull();

    act(() => latest!.pressEditingKey('up'));
    expect(latest!.mobileComposer!.value).toBe('older entry');
    expect(localStorage.getItem(getSessionDraftKey('session-a'))).toBe(
      'unsent draft',
    );
  });

  // 【補足】複数行の下書きでは、まず行間をカーソル移動し、先頭行より上へ出ようとしたときに
  // 初めて履歴を呼び出す。
  it('moves caret across multiline draft rows before recalling history on touch up/down', async () => {
    mockTouchDevice();
    localStorage.setItem(
      'qwen-web-shell-history',
      JSON.stringify(['older entry']),
    );
    await mount();
    const draft = 'line one\nline two';
    typeText(draft);
    textarea().setSelectionRange(draft.length, draft.length);

    act(() => latest!.pressEditingKey('up'));
    expect(latest!.mobileComposer!.value).toBe(draft);
    expect(textarea().selectionStart).toBe(8);

    act(() => latest!.pressEditingKey('up'));
    expect(latest!.mobileComposer!.value).toBe(draft);
    expect(textarea().selectionStart).toBe(0);

    act(() => latest!.pressEditingKey('up'));
    expect(latest!.mobileComposer!.value).toBe('older entry');

    act(() => latest!.pressEditingKey('down'));
    expect(latest!.mobileComposer!.value).toBe(draft);
  });

  // 【補足】シェルモードではプロンプト履歴ではなくシェルコマンド履歴を使う。
  it('cycles shell history via touch up/down keys in shell mode', async () => {
    mockTouchDevice();
    localStorage.setItem(
      'qwen-web-shell-history',
      JSON.stringify(['prompt only']),
    );
    localStorage.setItem(
      'qwen-web-shell-command-history',
      JSON.stringify(['ls -la', 'git status']),
    );
    await mount({ shellModeEnabled: true });
    act(() => latest!.setShellMode(true));

    act(() => latest!.pressEditingKey('up'));
    expect(latest!.mobileComposer!.value).toBe('git status');
    act(() => latest!.pressEditingKey('up'));
    expect(latest!.mobileComposer!.value).toBe('ls -la');
    act(() => latest!.pressEditingKey('down'));
    expect(latest!.mobileComposer!.value).toBe('git status');
    act(() => latest!.pressEditingKey('down'));
    expect(latest!.mobileComposer!.value).toBe('');
  });

  it('restores draft top tags when paging back down to the shell draft', async () => {
    mockTouchDevice();
    localStorage.setItem(
      'qwen-web-shell-command-history',
      JSON.stringify(['git status']),
    );
    await mount({ shellModeEnabled: true });
    act(() => latest!.setShellMode(true));
    const draftTag = {
      id: 'file:draft.txt',
      value: 'draft.txt',
      serialized: '@draft.txt',
    };
    typeText('ls -la');
    act(() => latest!.addTags([draftTag]));

    act(() => latest!.pressEditingKey('up'));
    expect(latest!.mobileComposer!.value).toBe('git status');
    expect(latest!.composerTags).toEqual([]);

    act(() => latest!.pressEditingKey('down'));
    expect(latest!.mobileComposer!.value).toBe('ls -la');
    expect(latest!.composerTags).toEqual([draftTag]);
  });

  // 【補足】矢印キーでの履歴呼び出しが無効なら何もしない。閲覧中に無効化されたら下書きへ戻す。
  it('respects arrowKeyHistoryEnabled on touch up/down and restores draft if disabled mid-browse', async () => {
    mockTouchDevice();
    localStorage.setItem(
      'qwen-web-shell-history',
      JSON.stringify(['blocked entry']),
    );
    const mounted = await mount({ arrowKeyHistoryEnabled: false });

    act(() => latest!.pressEditingKey('up'));
    expect(latest!.mobileComposer!.value).toBe('');

    mounted.setArrowKeyHistoryEnabled(true);
    typeText('my draft');
    textarea().setSelectionRange(8, 8);
    act(() => latest!.pressEditingKey('up'));
    expect(latest!.mobileComposer!.value).toBe('blocked entry');

    mounted.setArrowKeyHistoryEnabled(false);
    expect(latest!.mobileComposer!.value).toBe('my draft');
  });

  // 【補足】履歴閲覧中は、折り返しで複数行に見える 1 行の項目でも、↑ 1 回で次の（古い）項目へ進む。
  it('pages soft-wrapped single-line history entries in one tap while browsing', async () => {
    mockTouchDevice();
    const older = 'older prompt';
    const wrapped = 'a'.repeat(24);
    localStorage.setItem(
      'qwen-web-shell-history',
      JSON.stringify([older, wrapped]),
    );
    await mount();
    const el = textarea();
    el.style.border = '0';
    Object.defineProperty(el, 'clientWidth', {
      configurable: true,
      value: 150,
    });
    const rectSpy = vi
      .spyOn(Range.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: Range) {
        return {
          top: Math.floor(this.startOffset / 8) * 10,
        } as DOMRect;
      });
    try {
      act(() => latest!.pressEditingKey('up'));
      expect(latest!.mobileComposer!.value).toBe(wrapped);
      el.setSelectionRange(wrapped.length, wrapped.length);
      // Even though `wrapped` wraps across 3 visual rows, one more Up steps
      // straight to the older entry while paging history.
      // `wrapped` は見た目上 3 行に折り返されているが、履歴をめくっている間は、
      // もう 1 回 ↑ を押すとそのまま古い項目へ進む。
      act(() => latest!.pressEditingKey('up'));
      expect(latest!.mobileComposer!.value).toBe(older);
      act(() => latest!.pressEditingKey('down'));
      expect(latest!.mobileComposer!.value).toBe(wrapped);
      act(() => latest!.pressEditingKey('down'));
      expect(latest!.mobileComposer!.value).toBe('');
    } finally {
      rectSpy.mockRestore();
    }
  });
});

// 【補足】タッチ端末でのスラッシュコマンド補完メニュー（slashMenu）。sampleCommands は
// 組み込みコマンドとスキル、sampleSkills はセッションで使えるスキル一覧。
describe('mobile composer slash completion', () => {
  const sampleCommands: CommandInfo[] = [
    { name: 'help', description: 'Show available commands' },
    { name: 'skills', description: 'Invoke a skill' },
    { name: 'theme', description: 'Switch theme' },
    {
      name: 'verify-pr',
      description: 'Verify a pull request',
      source: 'skill',
      argumentHint: '<pr>',
    },
    {
      name: 'review',
      description: 'Review changed code',
      source: 'skill',
    },
  ];
  const sampleSkills: SkillInfo[] = [
    {
      name: 'verify-pr',
      description: 'Verify a pull request',
      argumentHint: '<pr>',
    },
    { name: 'review', description: 'Review changed code' },
  ];

  // 【補足】本文とカーソル位置（選択範囲）を指定して onChange を呼ぶ。メニューはカーソルの
  // ある行の '/...' を対象に開くので、カーソル位置も一緒に設定する必要がある。
  function typeAt(text: string, start = text.length, end = start) {
    const textarea = container!.querySelector<HTMLTextAreaElement>(
      '[data-web-shell-composer-editor]',
    )!;
    act(() => {
      latest!.mobileComposer!.onChange({
        target: Object.assign(textarea, {
          value: text,
          selectionStart: start,
          selectionEnd: end,
        }),
      } as React.ChangeEvent<HTMLTextAreaElement>);
    });
  }

  // 【補足】'/' でメニューが開き、入力に応じて絞り込まれ、選択すると '/verify-pr ' が入って
  // カーソルが末尾に移りメニューが閉じる。from/to は置き換え対象の範囲。
  it('opens slashMenu on / with skills, filters as typed, and accepts a skill into the textarea', async () => {
    mockTouchDevice();
    await mount({ commands: sampleCommands, skills: sampleSkills });

    typeAt('/');
    expect(latest!.slashMenu).not.toBeNull();
    expect(latest!.slashMenu!.items.map((item) => item.label)).toContain(
      '/verify-pr',
    );
    expect(latest!.slashMenu!.items.map((item) => item.label)).toContain(
      '/review',
    );

    typeAt('/ver');
    expect(latest!.slashMenu).toMatchObject({ from: 0, to: 4 });
    expect(latest!.slashMenu!.items.map((item) => item.label)).toEqual([
      '/verify-pr',
    ]);

    const textarea = container!.querySelector<HTMLTextAreaElement>(
      '[data-web-shell-composer-editor]',
    )!;
    let accepted = false;
    act(() => {
      accepted = latest!.acceptSlashCompletion(0, true);
    });
    expect(accepted).toBe(true);
    expect(latest!.getText()).toBe('/verify-pr ');
    expect(textarea.value).toBe('/verify-pr ');
    expect(textarea.selectionStart).toBe('/verify-pr '.length);
    expect(textarea.selectionEnd).toBe('/verify-pr '.length);
    expect(document.activeElement).toBe(textarea);
    expect(latest!.slashMenu).toBeNull();

    typeAt('');
    expect(latest!.slashMenu).toBeNull();
  });

  // 【補足】'/skills' を選ぶと、続けてスキル名のサブコマンドメニューが先頭選択で開く。
  it('transitions from /skills to skill subcommands starting at index 0', async () => {
    mockTouchDevice();
    await mount({ commands: sampleCommands, skills: sampleSkills });

    typeAt('/sk');
    expect(latest!.slashMenu!.items.map((item) => item.label)).toEqual([
      '/skills',
    ]);

    act(() => {
      latest!.acceptSlashCompletion(0, true);
    });
    expect(latest!.getText()).toBe('/skills ');
    expect(latest!.slashMenu).not.toBeNull();
    expect(latest!.slashMenu!.kind).toBe('subcommand');
    expect(latest!.slashMenu!.selectedIndex).toBe(0);
    expect(latest!.slashMenu!.items.map((item) => item.label)).toEqual([
      'verify-pr',
      'review',
    ]);

    act(() => {
      latest!.acceptSlashCompletion(1, true);
    });
    expect(latest!.getText()).toBe('/skills review ');
    expect(latest!.slashMenu).toBeNull();
  });

  // 【補足】スキル一覧は後から遅延読み込みされることがある。開いているメニューは、届いた時点で更新される。
  it('refreshes an open mobile slashMenu when lazily loaded skills arrive', async () => {
    mockTouchDevice();
    const mounted = await mount({
      commands: [{ name: 'help', description: 'Show available commands' }],
      skills: [],
      allowEmptySlashMenu: true,
    });

    typeAt('/ver');
    expect(latest!.slashMenu).not.toBeNull();
    expect(latest!.slashMenu!.items).toEqual([]);

    mounted.updateProps({
      commands: sampleCommands,
      skills: sampleSkills,
      allowEmptySlashMenu: false,
    });
    expect(latest!.slashMenu).not.toBeNull();
    expect(latest!.slashMenu!.items.map((item) => item.label)).toEqual([
      '/verify-pr',
    ]);
  });

  // 【補足】複数行の本文中の '/ver' 行でもメニューが開き、選択時はその範囲だけを置き換える。
  // 範囲選択やカーソル移動に応じて開閉する。
  it('handles multiline slash queries, preserves sibling lines, and tracks selection changes', async () => {
    mockTouchDevice();
    await mount({ commands: sampleCommands, skills: sampleSkills });

    const draft = 'context\n/ver\ntrailing';
    typeAt(draft, 'context\n/ver'.length);
    expect(latest!.slashMenu).toMatchObject({ from: 8, to: 12 });

    const textarea = container!.querySelector<HTMLTextAreaElement>(
      '[data-web-shell-composer-editor]',
    )!;
    // Non-empty selection closes the menu.
    // 範囲選択（空でない選択）になるとメニューは閉じる。
    act(() => {
      textarea.setSelectionRange(9, 12);
      latest!.mobileComposer!.onSelect?.({
        currentTarget: textarea,
      } as React.SyntheticEvent<HTMLTextAreaElement>);
    });
    expect(latest!.slashMenu).toBeNull();

    // Moving caret back to end of the slash line reopens it.
    // カーソルをスラッシュ行の末尾に戻すと再び開く。
    act(() => {
      textarea.setSelectionRange(12, 12);
      latest!.mobileComposer!.onSelect?.({
        currentTarget: textarea,
      } as React.SyntheticEvent<HTMLTextAreaElement>);
    });
    expect(latest!.slashMenu).toMatchObject({ from: 8, to: 12 });

    // Accepting replaces only the active slash range and places the caret after it.
    // 確定すると対象のスラッシュ範囲だけを置き換え、カーソルをその直後に置く。
    act(() => {
      latest!.acceptSlashCompletion(0, true);
    });
    expect(latest!.getText()).toBe('context\n/verify-pr \ntrailing');
    expect(textarea.selectionStart).toBe('context\n/verify-pr '.length);
    expect(textarea.selectionEnd).toBe('context\n/verify-pr '.length);

    // Moving caret onto a non-slash line closes an open menu.
    // スラッシュを含まない行へカーソルを動かすと、開いているメニューは閉じる。
    typeAt('context\n/ver', 12);
    expect(latest!.slashMenu).not.toBeNull();
    act(() => {
      textarea.setSelectionRange(3, 3);
      latest!.mobileComposer!.onSelect?.({
        currentTarget: textarea,
      } as React.SyntheticEvent<HTMLTextAreaElement>);
    });
    expect(latest!.slashMenu).toBeNull();
  });

  // 【補足】メニューのパネルをタップしたことによる blur（keepSlashMenu 指定）では開いたまま、
  // それ以外の要因（通常の blur・ダイアログ・シェルモード・無効化・クリア・セッション切替）では閉じる。
  it('keeps slashMenu open on keepSlashMenu blur and closes it on ordinary blur, dialog, shell, disabled, clear, and session switch', async () => {
    mockTouchDevice();
    const mounted = await mount({
      commands: sampleCommands,
      skills: sampleSkills,
      sessionId: 'session-1',
      atWorkspaceCwd: '/work',
      shellModeEnabled: true,
    });

    typeAt('/');
    expect(latest!.slashMenu).not.toBeNull();

    // Blur while interacting with the slash panel keeps it open and still saves draft.
    // スラッシュパネル操作中の blur ではメニューを開いたまま、下書きは保存する。
    act(() => {
      latest!.mobileComposer!.onBlur(undefined, { keepSlashMenu: true });
    });
    expect(latest!.slashMenu).not.toBeNull();
    expect(localStorage.getItem(getSessionDraftKey('session-1'))).toBe('/');

    // Ordinary blur closes the menu.
    // 通常の blur ではメニューが閉じる。
    act(() => {
      latest!.mobileComposer!.onBlur();
    });
    expect(latest!.slashMenu).toBeNull();

    // dialogOpen closes the menu on touch.
    // タッチ端末では dialogOpen でメニューが閉じる。
    typeAt('/ver');
    expect(latest!.slashMenu).not.toBeNull();
    mounted.updateProps({ dialogOpen: true });
    expect(latest!.slashMenu).toBeNull();
    mounted.updateProps({ dialogOpen: false });

    // shellMode closes the menu on touch.
    // タッチ端末ではシェルモードでメニューが閉じる。
    typeAt('/ver');
    expect(latest!.slashMenu).not.toBeNull();
    act(() => latest!.setShellMode(true));
    expect(latest!.slashMenu).toBeNull();
    act(() => latest!.setShellMode(false));

    // disabled closes the menu on touch.
    // タッチ端末では disabled でメニューが閉じる。
    typeAt('/ver');
    expect(latest!.slashMenu).not.toBeNull();
    mounted.updateProps({ disabled: true });
    expect(latest!.slashMenu).toBeNull();
    mounted.updateProps({ disabled: false });

    // clear() closes the menu on touch.
    // タッチ端末では clear() でメニューが閉じる。
    typeAt('/ver');
    expect(latest!.slashMenu).not.toBeNull();
    act(() => latest!.clear());
    expect(latest!.slashMenu).toBeNull();

    // Switching sessions closes the menu on touch.
    // タッチ端末ではセッション切替でメニューが閉じる。
    typeAt('/ver');
    expect(latest!.slashMenu).not.toBeNull();
    mounted.switchSession('session-2', '/work');
    expect(latest!.slashMenu).toBeNull();
  });

  // 【補足】展開エディタ（ダイアログ）での入力では、背後のメイン入力欄のメニューを開かない。
  it('does not open main composer slashMenu while typing in the expanded editor dialog', async () => {
    mockTouchDevice();
    await mount({
      commands: sampleCommands,
      skills: sampleSkills,
      expanded: true,
    });
    const expanded =
      container!.querySelector<HTMLTextAreaElement>('[data-expanded]')!;
    act(() => {
      latest!.mobileComposer!.onChange({
        target: Object.assign(expanded, {
          value: '/ver',
          selectionStart: 4,
          selectionEnd: 4,
        }),
      } as React.ChangeEvent<HTMLTextAreaElement>);
    });
    expect(latest!.getText()).toBe('/ver');
    expect(latest!.slashMenu).toBeNull();
  });

  // 【補足】タブレットの外付けキーボードで ↑↓・Esc・Enter によるメニュー操作ができること。
  // IME 変換中のキー（isComposing / keyCode 229）は無視し、preventDefault も呼ばない。
  it('supports hardware keyboard navigation and ignores composing keys while mobile slashMenu is open', async () => {
    mockTouchDevice();
    await mount({ commands: sampleCommands, skills: sampleSkills });
    typeAt('/');
    expect(latest!.slashMenu!.selectedIndex).toBe(0);
    const textarea = container!.querySelector<HTMLTextAreaElement>(
      '[data-web-shell-composer-editor]',
    )!;

    const fireKey = (key: string, isComposing = false) => {
      const preventDefault = vi.fn();
      act(() => {
        latest!.mobileComposer!.onKeyDown?.({
          key,
          keyCode: isComposing ? 229 : 0,
          shiftKey: false,
          metaKey: false,
          ctrlKey: false,
          altKey: false,
          currentTarget: textarea,
          nativeEvent: { isComposing },
          preventDefault,
        } as unknown as React.KeyboardEvent<HTMLTextAreaElement>);
      });
      return preventDefault;
    };

    expect(fireKey('ArrowDown', true)).not.toHaveBeenCalled();
    expect(latest!.slashMenu!.selectedIndex).toBe(0);

    expect(fireKey('ArrowDown')).toHaveBeenCalledOnce();
    expect(latest!.slashMenu!.selectedIndex).toBe(1);

    expect(fireKey('ArrowUp')).toHaveBeenCalledOnce();
    expect(latest!.slashMenu!.selectedIndex).toBe(0);

    expect(fireKey('Escape')).toHaveBeenCalledOnce();
    expect(latest!.slashMenu).toBeNull();

    typeAt('/ver');
    expect(fireKey('Enter')).toHaveBeenCalledOnce();
    expect(latest!.getText()).toBe('/verify-pr ');
    expect(latest!.slashMenu).toBeNull();
  });

  // 【補足】メニューは openSlashMenu()・insertText('/')・編集キー行の '/' のどれからでも開く。
  it('opens mobile slashMenu via openSlashMenu, insertText("/"), and the touch editing-row slash key', async () => {
    mockTouchDevice();
    await mount({ commands: sampleCommands, skills: sampleSkills });

    let opened = false;
    act(() => {
      opened = latest!.openSlashMenu();
    });
    expect(opened).toBe(true);
    expect(latest!.getText()).toBe('/');
    expect(latest!.slashMenu).not.toBeNull();
    expect(latest!.slashMenu!.items.map((item) => item.label)).toContain(
      '/verify-pr',
    );

    act(() => latest!.clear());
    expect(latest!.slashMenu).toBeNull();

    act(() => latest!.insertText('/'));
    expect(latest!.getText()).toBe('/');
    expect(latest!.slashMenu).not.toBeNull();
    expect(latest!.slashMenu!.items.map((item) => item.label)).toContain(
      '/review',
    );

    act(() => latest!.clear());
    act(() => latest!.pressEditingKey('slash'));
    expect(latest!.getText()).toBe('/');
    expect(latest!.slashMenu).not.toBeNull();
    expect(latest!.slashMenu!.items.map((item) => item.label)).toContain(
      '/verify-pr',
    );

    // Mid-line slash remains literal without popping the slash menu.
    // 行の途中の '/' はただの文字として扱い、メニューは開かない。
    typeAt('abc', 3);
    act(() => latest!.pressEditingKey('slash'));
    expect(latest!.getText()).toBe('abc/');
    expect(latest!.slashMenu).toBeNull();
  });

  // 【補足】メニューが開いている間の ↑↓ は、履歴呼び出しではなくメニューの選択移動になる。
  it('moves open mobile slashMenu selection on touch up/down instead of recalling history', async () => {
    mockTouchDevice();
    localStorage.setItem(
      'qwen-web-shell-history',
      JSON.stringify(['from history']),
    );
    await mount({ commands: sampleCommands, skills: sampleSkills });

    act(() => latest!.pressEditingKey('slash'));
    expect(latest!.slashMenu).not.toBeNull();
    expect(latest!.slashMenu!.selectedIndex).toBe(0);

    act(() => latest!.pressEditingKey('down'));
    expect(latest!.slashMenu!.selectedIndex).toBe(1);
    expect(latest!.getText()).toBe('/');

    act(() => latest!.pressEditingKey('up'));
    expect(latest!.slashMenu!.selectedIndex).toBe(0);
    expect(latest!.getText()).toBe('/');
  });
});
