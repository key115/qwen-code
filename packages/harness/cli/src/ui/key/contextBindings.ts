/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Context-aware key binding declarations.
 *
 * Defines the three-tuple `{context, key, action}` binding format.
 * Each ContextBindingBlock declares bindings for a single context.
 */
// コンテキスト別のキー割り当てを定義する。
// 各割り当てはコンテキスト・キー・アクションの3要素からなり、ContextBindingBlock に1つのコンテキストの割り当てをまとめる。

import type { KeyboardContextName } from '../contexts/KeyboardContextRegistry.js';
import {
  DEFAULT_IMAGE_PASTE_KEY_PATTERNS,
  getDefaultTextPasteKeyPatterns,
  KeyBinding,
} from './keyBindings.js';
import type { Key } from '../contexts/KeypressContext.js';
import { SHIFT_TAB_KEY } from '../constants/shortcuts.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
// 型

/**
 * A block of bindings for a single context.
 * Keys are key patterns (e.g. 'ctrl+c'), values are action names (e.g. 'app:interrupt').
 * A null value explicitly unbinds a key in this context.
 */
// コンテキスト1つ分の割り当て。
// キーに ctrl+c などの入力パターン、値に app:interrupt などのアクション名を指定する。
// 値を null にすると、そのコンテキストでキーの割り当てを明示的に解除する。
export interface ContextBindingBlock {
  context: KeyboardContextName;
  penetrate?: boolean; // If true, bindings in this context are never shadowed（true の場合、このコンテキストの割り当ては、ほかのコンテキストで同じキーが使われても優先される。）
  bindings: Record<string, string | null>;
}

/**
 * A single parsed binding ready for matching.
 */
// 解析を終え、キーイベントと照合できる1件の割り当て。
export interface ParsedContextBinding {
  context: KeyboardContextName;
  keyBinding: KeyBinding;
  action: string;
  penetrate: boolean;
}

// ---------------------------------------------------------------------------
// Default context bindings
// ---------------------------------------------------------------------------
// コンテキスト別の既定のキー割り当て。

function createActionBindings(
  keyPatterns: readonly string[],
  action: string,
): Record<string, string> {
  return Object.fromEntries(
    keyPatterns.map((keyPattern) => [keyPattern, action]),
  );
}

const defaultTextPasteActionBindings = createActionBindings(
  getDefaultTextPasteKeyPatterns(),
  'input:paste',
);
const defaultImagePasteActionBindings = createActionBindings(
  DEFAULT_IMAGE_PASTE_KEY_PATTERNS,
  'input:pasteImage',
);

/**
 * Default context bindings organized by context. This is the single source
 * of truth for the context routing system.
 */
// 既定のキー割り当てをコンテキストごとにまとめる。
// コンテキストへの振り分けでは、この定義を基準にする。
export const defaultContextBindings: ContextBindingBlock[] = [
  // ----- Layer 1: Global (always active, penetrates) -----
  // NOTE: ctrl+c is intentionally NOT in the penetrating block.
  // It's in the non-penetrating Global block below so that higher-priority
  // contexts (e.g. Chat:edit:clear, HistorySearch:history:search:cancel)
  // can handle Ctrl+C first and return false to bubble to the legacy quit
  // handler, which preserves the dual-handler flow:
  //   InputPrompt clears text + resets completion → AppContainer counts presses.
  // 第1層は常時有効で、ほかのコンテキストに優先する Global。
  // Ctrl+C は意図的にここから外し、後述の Global の通常の割り当てに置く。
  // これにより Chat の edit:clear や HistorySearch の history:search:cancel が先に処理できる。
  // false を返すと従来の終了ハンドラーにも伝わり、InputPrompt がテキストや補完状態を消した後で AppContainer が押下回数を数える。
  {
    context: 'Global',
    penetrate: true,
    bindings: {
      'ctrl+d': 'app:exit',
      'ctrl+z': 'app:suspend',
      f12: 'app:showErrorDetails',
      'ctrl+t': 'app:toggleTodos',
      'alt+m': 'app:toggleMarkdown',
      'ctrl+o': 'app:showMoreLines',
      f8: 'app:dumpFrame',
      f5: 'dev:relaunch',
    },
  },
  // Non-penetrating Global bindings — checked LAST, after all context-specific
  // bindings. This allows escape/ctrl+c to be overridden by Dialog, Chat, etc.
  // Global の通常の割り当ては、各コンテキスト固有の割り当てをすべて調べた後で照合する。
  // これにより Dialog や Chat が Esc や Ctrl+C の動作を上書きできる。
  {
    context: 'Global',
    penetrate: false,
    bindings: {
      'ctrl+c': 'app:interrupt',
      escape: 'app:escape',
      [SHIFT_TAB_KEY]: 'app:cyclePermissionMode',
      'ctrl+y': 'app:toggleYolo',
    },
  },

  // ----- Layer 2: Main views -----
  // 第2層はメインビュー。
  {
    context: 'Chat',
    bindings: {
      // Escape — Chat owns ESC so double-press rewind works.
      // When the handler returns false (e.g. during streaming), the dispatch
      // cascades to Global's app:escape for stream cancellation.
      // Chat が Esc を受け持つため、2回押して巻き戻せる。
      // ストリーミング中などにハンドラーが false を返すと、Global の app:escape に渡ってストリームを取り消せる。
      escape: 'chat:escape',
      // Text Input
      // テキスト入力
      enter: 'input:submit',
      'ctrl+enter': 'input:newline',
      'cmd+enter': 'input:newline',
      'alt+enter': 'input:newline',
      'shift+enter': 'input:newline',
      'ctrl+j': 'input:newline',
      tab: 'input:queueMessage',
      ...defaultTextPasteActionBindings,
      ...defaultImagePasteActionBindings,
      'ctrl+x': 'input:openExternalEditor',
      // Stash. Raw mode disables IXON, so ctrl+s never reaches flow control.
      // 下書きの一時保管。
      // raw モードでは IXON が無効なので、Ctrl+S はフロー制御に使われない。
      'ctrl+s': 'input:stash',
      'alt+w': 'chat:workflowKeywordToggle',
      // History
      // 入力履歴。
      'ctrl+p': 'history:previous',
      'ctrl+n': 'history:next',
      'ctrl+r': 'history:search:start',
      // Shell focus
      // シェルへのフォーカス。
      'ctrl+b': 'app:toggleBackgroundShell',
      'ctrl+l': 'app:toggleBackgroundShellList',
      // Editing
      // 編集
      backspace: 'edit:deleteLeft',
      'ctrl+h': 'edit:deleteLeft',
      delete: 'edit:deleteRight',
      // NOTE: ctrl+d is NOT bound here. Global penetrating binds ctrl+d → app:exit
      // (exits when buffer empty, returns false when buffer has text).
      // When app:exit returns false, the Chat fallback (handleInput → buffer.handleInput)
      // handles ctrl+d as DELETE_CHAR_RIGHT. No explicit Chat binding needed.
      // Ctrl+D はここには割り当てない。
      // Global の最優先の割り当て app:exit が、バッファが空なら終了し、テキストがあれば false を返す。
      // その場合は Chat のフォールバックが handleInput から buffer.handleInput に渡し、DELETE_CHAR_RIGHT として処理するので、Chat に同じキーを明示する必要はない。
      'ctrl+k': 'edit:deleteRightAll',
      'ctrl+u': 'edit:deleteLeftAll',
      'ctrl+w': 'edit:deleteWordLeft',
      'ctrl+backspace': 'edit:deleteWordLeft',
      'alt+backspace': 'edit:deleteWordLeft',
      'ctrl+delete': 'edit:deleteWordRight',
      'alt+delete': 'edit:deleteWordRight',
      'alt+d': 'edit:deleteWordRight',
      'ctrl+c': 'edit:clear',
      // Cursor
      // カーソルの移動。
      'ctrl+a': 'cursor:home',
      home: 'cursor:home',
      'ctrl+e': 'cursor:end',
      end: 'cursor:end',
      up: 'cursor:up',
      down: 'cursor:down',
      left: 'cursor:left',
      right: 'cursor:right',
      'ctrl+f': 'cursor:right',
      'ctrl+left': 'cursor:wordLeft',
      'alt+left': 'cursor:wordLeft',
      'alt+b': 'cursor:wordLeft',
      'ctrl+right': 'cursor:wordRight',
      'alt+right': 'cursor:wordRight',
      'alt+f': 'cursor:wordRight',
      // Undo/Redo
      // 取り消しとやり直し。
      'cmd+z': 'edit:undo',
      'alt+z': 'edit:undo',
      'ctrl+shift+z': 'edit:redo',
      'cmd+shift+z': 'edit:redo',
      'alt+shift+z': 'edit:redo',
      // Scrolling
      // スクロール
      'shift+up': 'scroll:up',
      'shift+down': 'scroll:down',
      'ctrl+home': 'scroll:home',
      'shift+home': 'scroll:home',
      'ctrl+end': 'scroll:end',
      'shift+end': 'scroll:end',
      pageup: 'scroll:pageUp',
      pagedown: 'scroll:pageDown',
    },
  },

  // ----- Layer 3: Overlay modes -----
  // 第3層はオーバーレイのモード。
  {
    context: 'Autocomplete',
    bindings: {
      tab: 'suggest:accept',
      enter: 'suggest:accept',
      up: 'suggest:focusPrevious',
      'ctrl+p': 'suggest:focusPrevious',
      down: 'suggest:focusNext',
      'ctrl+n': 'suggest:focusNext',
      right: 'suggest:expand',
      left: 'suggest:collapse',
      escape: 'basic:cancel',
    },
  },

  {
    context: 'AgentRail',
    bindings: {
      up: 'agentRail:up',
      down: 'agentRail:down',
      enter: 'agentRail:select',
      escape: 'agentRail:escape',
    },
  },

  {
    context: 'HistorySearch',
    bindings: {
      'ctrl+r': 'history:search:next',
      tab: 'history:search:accept',
      escape: 'history:search:accept',
      enter: 'history:search:submit',
      'ctrl+c': 'history:search:cancel',
    },
  },

  {
    context: 'CommandSearch',
    bindings: {
      up: 'suggest:focusPrevious',
      down: 'suggest:focusNext',
      tab: 'suggest:accept',
      enter: 'suggest:accept',
      escape: 'basic:cancel',
    },
  },

  {
    context: 'VimNormal',
    bindings: {
      // Motions
      // Vim の移動操作。
      h: 'vim:motion:h',
      j: 'vim:motion:j',
      k: 'vim:motion:k',
      l: 'vim:motion:l',
      w: 'vim:motion:w',
      b: 'vim:motion:b',
      e: 'vim:motion:e',
      '0': 'vim:motion:lineStart',
      $: 'vim:motion:lineEnd',
      // Operators
      // Vim のオペレーター。
      d: 'vim:operator:d',
      c: 'vim:operator:c',
      y: 'vim:operator:y',
      x: 'vim:operator:x',
      // Enter INSERT
      // 挿入モードに入る。
      i: 'vim:enterInsert:i',
      a: 'vim:enterInsert:a',
      'shift+a': 'vim:enterInsert:A',
      'shift+i': 'vim:enterInsert:I',
      o: 'vim:enterInsert:o',
      'shift+o': 'vim:enterInsert:O',
      // Other
      // その他
      '/': 'vim:search',
      u: 'vim:undo',
      'ctrl+r': 'vim:redo',
    },
  },

  // ----- Layer 4: Modal overlays -----
  // 第4層はモーダルのオーバーレイ。
  {
    context: 'Dialog',
    bindings: {
      escape: 'dialog:escape',
      enter: 'dialog:confirm',
      up: 'dialog:navigate:up',
      down: 'dialog:navigate:down',
      tab: 'dialog:tab:next',
      [SHIFT_TAB_KEY]: 'dialog:tab:previous',
      left: 'dialog:navigate:left',
      right: 'dialog:navigate:right',
      'ctrl+r': 'model:refresh',
      // Opens the filter in lists that keep their search box unfocused until
      // asked (SettingsListPanel's `searchTrigger: 'slash'`). Lists whose
      // search box is always focused never see it — their text input consumes
      // the key first, and their panel declines the action.
      // 必要なときだけ検索欄にフォーカスする一覧では、この操作で絞り込みを開く。
      // SettingsListPanel の searchTrigger が slash の場合が該当する。
      // 検索欄に常時フォーカスする一覧では入力欄が先にキーを処理し、パネルもこのアクションを受け付けない。
      '/': 'dialog:search',
      // Inline editing
      // その場での編集。
      backspace: 'edit:deleteLeft',
      delete: 'edit:deleteRight',
      'ctrl+h': 'edit:deleteLeft',
      'ctrl+l': 'dialog:clearItem',
      home: 'cursor:home',
      end: 'cursor:end',
      'ctrl+a': 'cursor:home',
      'ctrl+e': 'cursor:end',
      'ctrl+k': 'edit:deleteRightAll',
      'ctrl+u': 'edit:deleteLeftAll',
      'ctrl+w': 'edit:deleteWordLeft',
      // Paste
      // 貼り付け。
      ...defaultTextPasteActionBindings,
      ...defaultImagePasteActionBindings,
      // Scrolling
      // スクロール
      'shift+up': 'scroll:up',
      'shift+down': 'scroll:down',
      pageup: 'scroll:pageUp',
      pagedown: 'scroll:pageDown',
      // External editor (used by ExitPlanModeDialog)
      // 外部エディター。
      // ExitPlanModeDialog で使う。
      'ctrl+x': 'input:openExternalEditor',
    },
  },

  {
    context: 'Fullscreen',
    bindings: {
      escape: 'fullscreen:dismiss',
      q: 'fullscreen:dismiss',
      up: 'dialog:navigate:up',
      down: 'dialog:navigate:down',
      // Scrolling
      // スクロール
      'shift+up': 'scroll:up',
      'shift+down': 'scroll:down',
      pageup: 'scroll:pageUp',
      pagedown: 'scroll:pageDown',
    },
  },

  // ----- Layer 5: Shared primitives -----
  // 第5層は共通部品。
  {
    context: 'Select',
    bindings: {
      up: 'select:previous',
      'ctrl+p': 'select:previous',
      down: 'select:next',
      'ctrl+n': 'select:next',
      enter: 'select:accept',
      escape: 'select:cancel',
      // NOTE: j/k intentionally removed — they conflict with search/text input
      // in dialogs that combine Select with a search box.
      // Select と検索欄を組み合わせたダイアログでは検索やテキスト入力と競合するため、j と k の割り当てを外している。
    },
  },

  {
    context: 'Tabs',
    bindings: {
      tab: 'tabs:next',
      right: 'tabs:next',
      [SHIFT_TAB_KEY]: 'tabs:previous',
      left: 'tabs:previous',
    },
  },

  {
    context: 'Confirmation',
    bindings: {
      y: 'confirm:yes',
      enter: 'confirm:yes',
      n: 'confirm:no',
      escape: 'confirm:no',
      up: 'confirm:navigate:up',
      down: 'confirm:navigate:down',
    },
  },
];

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------
// キー割り当ての解析。

/**
 * Parse ContextBindingBlock[] into a flat array of ParsedContextBinding.
 * Each block's key patterns are parsed into KeyBinding instances for matching.
 *
 * Null-valued bindings are skipped (they represent explicit unbinds, used
 * in user overrides to remove a default binding).
 */
// ContextBindingBlock の配列を解析して、ParsedContextBinding の一次元配列にする。
// 各ブロックのキーパターンを照合用の KeyBinding インスタンスに変換する。
// null はユーザー設定が既定の割り当てを明示的に解除する値なので、結果には含めない。
export function parseContextBindings(
  blocks: ContextBindingBlock[],
): ParsedContextBinding[] {
  const result: ParsedContextBinding[] = [];

  for (const block of blocks) {
    const { context, penetrate = false, bindings } = block;

    for (const [keyPattern, action] of Object.entries(bindings)) {
      if (action === null) continue; // Explicit unbind（割り当ての明示的な解除。）

      try {
        const keyBinding = new KeyBinding(keyPattern);
        result.push({
          context,
          keyBinding,
          action,
          penetrate,
        });
      } catch {
        // Invalid key pattern — skip silently (will be reported in loadCustomKeybindings)
        // 無効なキーパターンはここでは通知せずに飛ばす。
        // loadCustomKeybindings で報告する。
      }
    }
  }

  return result;
}

/**
 * Pre-parsed default bindings, ready for use by ContextResolver.
 */
// ContextResolver がそのまま使えるように解析済みの既定の割り当て。
export const defaultParsedBindings: ParsedContextBinding[] =
  parseContextBindings(defaultContextBindings);

// ---------------------------------------------------------------------------
// Lookup helpers
// ---------------------------------------------------------------------------
// キー割り当てを検索するための補助関数。

/**
 * Index parsed bindings by context for efficient lookup.
 */
// 解析済みの割り当てを効率よく探せるよう、コンテキスト別に索引を作る。
export function indexBindingsByContext(
  bindings: ParsedContextBinding[],
): Map<KeyboardContextName, ParsedContextBinding[]> {
  const index = new Map<KeyboardContextName, ParsedContextBinding[]>();

  for (const binding of bindings) {
    let list = index.get(binding.context);
    if (!list) {
      list = [];
      index.set(binding.context, list);
    }
    list.push(binding);
  }

  return index;
}

/**
 * Find the first binding in a list that matches a key event.
 */
// 一覧で最初にキーイベントと一致する割り当てを探す。
export function findMatchingBinding(
  bindings: ParsedContextBinding[],
  key: Key,
): ParsedContextBinding | undefined {
  return bindings.find((b) => b.keyBinding.matches(key));
}
