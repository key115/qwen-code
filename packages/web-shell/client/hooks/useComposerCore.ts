// 【補足】このファイルの役割: Web Shell のチャット入力欄（コンポーザー）の中核ロジックを
// まとめた React カスタムフック useComposerCore() と、その周辺ユーティリティを定義する。
// - エディタ本体は CodeMirror 6（EditorView / EditorState）で構築し、スラッシュコマンド補完、
//   @ メンション、インラインタグ（ファイル参照などのチップ）、入力履歴、フォローアップ提案
//   （ゴーストテキスト）、画像・ファイル添付、大きな貼り付けの折りたたみ、下書き保存を扱う。
// - 主な呼び出し元は packages/web-shell/client/components/ChatEditor.tsx（useComposerCore()）。
//   EditorHandle / ComposerSubmitMetadata 型は components/managed/* でも参照される。
// - 関連ファイル: ./composer-draft-session.ts（下書きセッション）、./composer-draft-attachments.ts
//   （下書き添付）、../utils/composerTag.ts（タグのシリアライズ）、../completions/slashCompletion.ts
//   （スラッシュ補完）、./useAtMentionMenu.ts（@ メニュー）、../utils/touchCaret.ts（タッチ端末のキャレット）。
// 【補足】Java との違い: React フックは「関数コンポーネントの描画ごとに呼ばれる関数」で、
// useState / useRef / useEffect により状態・可変参照・副作用を描画間で保持する。
import {
  createElement,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useCallback,
  useMemo,
  type ReactNode,
  type ClipboardEventHandler,
  type DragEventHandler,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { FileTypeIcon } from '../components/FileTypeIcon';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  keymap,
  placeholder,
  tooltips,
  type DecorationSet,
} from '@codemirror/view';
import {
  EditorState,
  Compartment,
  Prec,
  Transaction,
  StateEffect,
  StateField,
  type ChangeDesc,
} from '@codemirror/state';
import {
  defaultKeymap,
  history,
  historyKeymap,
  isolateHistory,
} from '@codemirror/commands';
import {
  acceptCompletion,
  autocompletion,
  closeCompletion,
  completionStatus,
  moveCompletionSelection,
  startCompletion,
  type Completion,
} from '@codemirror/autocomplete';
import { minimalSetup } from 'codemirror';
import {
  isCoarsePointerDevice,
  useIsTouchComposer,
} from './useIsTouchComposer';
import type { CommandInfo } from '../adapters/types';
import type { PromptFile, PromptImage } from '../adapters/promptTypes';
import type { UseDaemonFollowupSuggestionReturn } from '@qwen-code/web-shell/daemon-react-sdk';
import { useOptionalComposerWorkspace } from './useComposerWorkspace.js';
import {
  getImplicitTabCompletion,
  getMissingSlashPrefixCompletion,
  getSlashCommandCompletionResult,
  type SkillInfo,
  type SlashArgumentCompleter,
  type SlashCommandCompletionResult,
} from '../completions/slashCompletion';
import {
  DEFAULT_COMMAND_CATEGORY_ORDER,
  type CommandDisplayCategoryOrder,
} from '../utils/commandDisplay';
import {
  getPromptHistoryStorageKey,
  getShellHistoryStorageKey,
  pushInputHistoryEntry,
  useInputHistory,
} from '../hooks/useInputHistory';
import { subscribeSidechannelRemotePrompt } from '../utils/remote-prompt-sidechannel';
import type { DaemonInputHistoryKind } from '../daemon/workspace/types';
import { MAX_INPUT_HISTORY_ENTRY_CHARS } from '@qwen-code/qwen-code-core/utils/input-history.js';
import {
  useAtMentionMenu,
  type AtMentionMenuState,
  type AtMentionWorkspaceActions,
} from './useAtMentionMenu';
import { useI18n } from '../i18n';
import { ArrowKeyHistoryContext } from '../WebShellContexts';
import {
  inputHighlight,
  inputHighlightTheme,
} from '../extensions/inputHighlight';
import { getShadowAwareActiveElement, isEditableTarget } from '../utils/dom';
import {
  caretGraphemeColumn,
  discardMirror,
  logicalLineStarts,
  lineContentEnd,
  visualLineStartsAround,
  nextGraphemeBoundary,
  offsetAtGraphemeColumn,
  lineIndexAt,
  revealCaret,
  touchLayoutFingerprint,
} from '../utils/touchCaret';
import { cssUrlValue } from '../utils/cssUrlVar';
import {
  createInputAnnotationsFromComposerTags,
  getComposerTagDisplay,
  getComposerTagIconUrl,
  getComposerTagLabel,
  getComposerTagSerialized,
  getComposerTagValue,
  isBuiltinComposerTagIconUrl,
  isPreviewableFileComposerTag,
  isValidComposerTag,
  parseUserMessageContentSafely,
} from '../utils/composerTag';
// Re-exported for existing importers; the definitions moved to
// utils/composerTag.ts so read-only consumers can reach them without pulling
// CodeMirror in (#11031).
//
// 日本語
// 既存の import 元のために再エクスポートしている。定義本体は utils/composerTag.ts に移動済みで、
// 読み取り専用の利用側が CodeMirror を巻き込まずに参照できるようにしている（#11031）。
export {
  getComposerTagDisplay,
  getComposerTagLabel,
  getComposerTagValue,
} from '../utils/composerTag';
import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import { isSafeImageSrc } from '../components/messages/Markdown';
import type {
  ComposerTagClickHandler,
  ComposerTagRenderer,
  UserMessageContentParser,
  WebShellComposerApi,
  WebShellComposerInput,
  WebShellComposerTag,
  WebShellComposerTagIconMap,
  WebShellComposerTagOptions,
  WebShellComposerTextOptions,
  WebShellBuiltinAtProvidersConfig,
  WebShellAtProvider,
} from '../customization';
import { useWebShellPortalRoot } from '../portalRoot';
import {
  dedupeAttachmentName,
  extractFiles,
  extractFileTransfer,
  hasFileTransferPayload,
  MAX_IMAGE_ATTACHMENT_DATA_BYTES,
  MAX_FILE_ATTACHMENT_DATA_BYTES,
  readImageTransfer,
  readFileTransfer,
  sanitizeAttachmentName,
  type ExtractedFileTransfer,
} from '../utils/imageIngestion';
import {
  createComposerDraftAttachmentStore,
  subtractDraftAttachments,
  type ComposerDraftAttachments,
} from './composer-draft-attachments';
import {
  findComposerDraftSession,
  getComposerDraftSession,
  type ComposerDraftChange,
  type ComposerDraftContent,
  type ComposerDraftSession,
} from './composer-draft-session';
import {
  createPastedTextFile,
  shouldFoldPastedText,
} from '../utils/largePaste';

const TOOLTIP_STYLE_ID = 'web-shell-tooltip-styles';

const EMPTY_ATTACHMENTS: ComposerDraftAttachments = { images: [], files: [] };
// Acceptance callbacks can outlive the composer instance that submitted them.
// 送信受理（acceptance）のコールバックは、送信したコンポーザーのインスタンスより長生きすることがある。
// 【補足】そのため下書きキーごとの「編集回数」をモジュールスコープ（全インスタンス共有）の Map で数え、
// 送信後に追加編集があったかを判定する（markComposerDraftEdited / ComposerDraftAssignment.editsAtSubmit）。
const composerDraftEdits = new Map<string, number>();

interface ComposerDraftAssignment {
  storageKey: string | undefined;
  assignedSessionId?: string;
  editsAtSubmit: number | undefined;
  canMigrate(): boolean;
}

function markComposerDraftEdited(key: string | undefined): void {
  if (key) composerDraftEdits.set(key, (composerDraftEdits.get(key) ?? 0) + 1);
}

const TOOLTIP_STYLES = `
[data-web-shell-tooltip-portal] {
  pointer-events: none;
}

[data-web-shell-tooltip-portal] .cm-tooltip {
  z-index: var(--web-shell-tooltip-z-index, 1000);
  pointer-events: auto;
}

[data-web-shell-tooltip-portal] .cm-tooltip-autocomplete {
  --web-shell-completion-label-width: 20ch;
  --web-shell-completion-column-gap: 2ch;
  --web-shell-completion-detail-start: calc(
    var(--web-shell-completion-label-width) +
      var(--web-shell-completion-column-gap)
  );
  min-width: 500px !important;
  max-width: 700px !important;
  max-height: 400px !important;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.4) !important;
  background: var(--background, #0d0d0d) !important;
  border: 1px solid var(--border, #2a2a2a) !important;
  border-radius: 6px !important;
  overflow: visible;
}

[data-web-shell-tooltip-portal] .cm-tooltip-autocomplete > ul {
  max-height: 380px !important;
  overflow: auto;
  border-radius: 6px;
  font-family: var(--font-mono, monospace);
  font-size: 13px;
  scrollbar-width: thin;
  scrollbar-color: var(--border) transparent;
}

[data-web-shell-tooltip-portal] .cm-tooltip-autocomplete > ul::-webkit-scrollbar {
  width: 6px;
  height: 6px;
}

[data-web-shell-tooltip-portal] .cm-tooltip-autocomplete > ul::-webkit-scrollbar-track {
  background: transparent;
}

[data-web-shell-tooltip-portal] .cm-tooltip-autocomplete > ul::-webkit-scrollbar-thumb {
  background: var(--border);
  border-radius: 3px;
}

[data-web-shell-tooltip-portal] .cm-tooltip-autocomplete ul li {
  display: flex !important;
  align-items: center;
  min-width: 0;
  padding: 4px 8px !important;
  color: var(--foreground, #e4e4e4) !important;
  overflow: hidden;
}

[data-web-shell-tooltip-portal] .cm-tooltip-autocomplete .cm-at-ref-completion-icon {
  display: block;
  width: 14px;
  height: 14px;
  flex: 0 0 auto;
  margin-right: 10px;
  background: currentColor;
  mask: var(--composer-tag-icon-url) center / contain no-repeat;
  -webkit-mask: var(--composer-tag-icon-url) center / contain no-repeat;
}

[data-web-shell-tooltip-portal] .cm-tooltip-autocomplete ul li:hover {
  background: var(--secondary, #1e1e1e) !important;
  color: var(--foreground, #e4e4e4) !important;
}

[data-web-shell-tooltip-portal] .cm-tooltip-autocomplete ul li[aria-selected] {
  background: var(--secondary, #1e1e1e) !important;
  color: var(--foreground, #e4e4e4) !important;
}

[data-web-shell-tooltip-portal] .cm-tooltip-autocomplete ul li:is(:hover, [aria-selected]) .cm-completionLabel {
  color: var(--agent-blue-500, #4a9eff);
}

[data-web-shell-tooltip-portal] .cm-tooltip-autocomplete completion-section {
  display: block !important;
  height: auto;
  margin: 6px 10px 4px;
  padding: 2px 0 4px !important;
  line-height: 1.2;
  color: var(--muted-foreground, #a1a1aa) !important;
  border-bottom: 1px solid var(--border) !important;
}

[data-web-shell-tooltip-portal] .cm-tooltip-autocomplete completion-section:first-of-type {
  margin-top: 6px;
}

[data-web-shell-tooltip-portal] .cm-tooltip-autocomplete .cm-completionLabel {
  font-family: var(--font-mono, monospace);
  flex-shrink: 0;
  width: var(--web-shell-completion-label-width);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

[data-web-shell-tooltip-portal] .cm-tooltip-autocomplete ul li.cm-at-ref-completion-extension .cm-completionLabel,
[data-web-shell-tooltip-portal] .cm-tooltip-autocomplete ul li.cm-at-ref-completion-mcp .cm-completionLabel,
[data-web-shell-tooltip-portal] .cm-tooltip-autocomplete ul li.cm-at-ref-completion-file .cm-completionLabel {
  width: calc(var(--web-shell-completion-label-width) - 20px);
}

[data-web-shell-tooltip-portal] .cm-tooltip-autocomplete .cm-completionDetail {
  flex: 1 1 auto;
  min-width: 0;
  font-style: normal;
  color: var(--muted-foreground);
  font-size: 13px;
  margin-left: var(--web-shell-completion-column-gap);
  opacity: 0.8;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

[data-web-shell-tooltip-portal] .cm-tooltip-autocomplete ul li.cm-file-completion .cm-completionLabel {
  flex: 1 1 auto;
  width: auto;
  min-width: 0;
  max-width: none;
}

[data-web-shell-tooltip-portal] .cm-tooltip-autocomplete ul li.cm-command-info-completion {
  display: grid !important;
  grid-template-columns: var(--web-shell-completion-label-width) minmax(0, 1fr);
  column-gap: var(--web-shell-completion-column-gap);
  align-items: baseline !important;
}

[data-web-shell-tooltip-portal] .cm-tooltip-autocomplete ul li.cm-command-info-completion .cm-completionLabel {
  min-width: 0;
  max-width: none;
}

[data-web-shell-tooltip-portal] .cm-tooltip-autocomplete ul li.cm-command-info-completion .cm-completionDetail {
  margin-left: 0;
  white-space: nowrap;
}

[data-web-shell-tooltip-portal] .cm-tooltip.cm-completionInfo {
  z-index: calc(var(--web-shell-tooltip-z-index, 1000) + 1);
  width: min(320px, calc(100vw - 32px));
  max-width: min(320px, calc(100vw - 32px)) !important;
  max-height: min(280px, calc(100vh - 32px));
  padding: 8px 10px;
  overflow: auto;
  border: 1px solid var(--border, #2a2a2a);
  border-radius: 6px;
  background: var(--muted, #161616);
  color: var(--foreground, #e4e4e4);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
  font-family: var(--font-sans, system-ui, sans-serif);
  font-size: 13px;
  line-height: 1.45;
  white-space: pre-line;
  overflow-wrap: anywhere;
  scrollbar-width: thin;
  scrollbar-color: var(--border) transparent;
}

[data-web-shell-tooltip-portal] .cm-completionInfo-hover {
  pointer-events: auto;
  z-index: calc(var(--web-shell-tooltip-z-index, 1000) + 1);
}

[data-web-shell-tooltip-portal] .cm-tooltip.cm-completionInfo::-webkit-scrollbar {
  width: 6px;
  height: 6px;
}

[data-web-shell-tooltip-portal] .cm-tooltip.cm-completionInfo::-webkit-scrollbar-track {
  background: transparent;
}

[data-web-shell-tooltip-portal] .cm-tooltip.cm-completionInfo::-webkit-scrollbar-thumb {
  background: var(--border);
  border-radius: 3px;
}

[data-web-shell-tooltip-portal] .cm-completionInfo.cm-completionInfo-right {
  margin-left: var(--web-shell-completion-column-gap);
}

[data-web-shell-tooltip-portal] .cm-completionInfo.cm-completionInfo-right-narrow {
  left: var(--web-shell-completion-detail-start);
}

[data-web-shell-tooltip-portal] .cm-completionInfo.cm-completionInfo-left {
  margin-right: var(--web-shell-completion-column-gap);
}

[data-web-shell-tooltip-portal] .cm-completionInfo.cm-completionInfo-left-narrow {
  right: var(--web-shell-completion-detail-start);
}
`;

// 【補足】補完ポップアップ（CodeMirror のツールチップ）用 CSS を、ドキュメントまたは Shadow DOM の
// ルートに一度だけ <style> として注入する。Web Shell は Shadow DOM 内に埋め込まれる場合があり、
// ページ全体の CSS が届かないためルートごとに注入する必要がある。
function ensureTooltipStyles(root: Document | ShadowRoot) {
  if (root.getElementById(TOOLTIP_STYLE_ID)) return;
  const ownerDocument = root instanceof Document ? root : root.ownerDocument;
  const style = ownerDocument.createElement('style');
  style.id = TOOLTIP_STYLE_ID;
  style.textContent = TOOLTIP_STYLES;
  if (root instanceof Document) {
    root.head.appendChild(style);
  } else {
    root.appendChild(style);
  }
}

function getTooltipStyleRoot(parent: HTMLElement): Document | ShadowRoot {
  const root = parent.getRootNode();
  return root instanceof ShadowRoot ? root : parent.ownerDocument;
}

/**
 * Compute the next selected index for an open, composer-owned slash-command
 * menu. History-recalled slash commands suppress the menu before this runs, so
 * arrow keys can keep walking input history in that path.
 * Returns null when there is nothing to select.
 *
 * 日本語
 * コンポーザーが管理するスラッシュコマンドメニューが開いているとき、次に選択する
 * インデックスを計算する。履歴から呼び戻したスラッシュコマンドではこの処理の前に
 * メニューが抑止されるため、その経路では矢印キーで入力履歴をたどり続けられる。
 * 選択対象が無いときは null を返す。
 * 【補足】(x % n + n) % n は負数でも 0..n-1 に収める剰余計算で、先頭で「上」を押すと末尾に回り込む。
 */
function nextSlashSelectionIndex(
  selectedIndex: number,
  count: number,
  direction: 'up' | 'down',
): number | null {
  if (count <= 0) return null;
  const delta = direction === 'up' ? -1 : 1;
  return (((selectedIndex + delta) % count) + count) % count;
}

function isSlashCommandCompletion(completion: Completion): boolean {
  return (
    typeof completion.apply === 'string' &&
    completion.apply.trim().startsWith('/')
  );
}

function hasCommandHoverInfo(completion: Completion): boolean {
  return isSlashCommandCompletion(completion);
}

function getCompletionInfoTitle(completion: Completion): string {
  if (typeof completion.apply === 'string') {
    return completion.apply.trim();
  }
  return completion.displayLabel?.trim() || completion.label;
}

function clearCompletionHoverInfo(portal: Element) {
  portal.querySelectorAll('.cm-completionInfo-hover').forEach((node) => {
    node.remove();
  });
}

// 【補足】スラッシュコマンド候補にマウスを乗せたとき、コマンド名と説明（detail）を
// マウス位置の近くに固定配置のツールチップとして表示する。画面右端・下端をはみ出す場合は
// 反対側に寄せる。非表示は scheduleClearCompletionHoverInfo() が 180ms 遅延で行う。
function showCompletionHoverInfo(
  anchor: HTMLElement,
  completion: Completion,
  event: MouseEvent,
) {
  if (!completion.detail || !hasCommandHoverInfo(completion)) return;
  const portal = anchor.closest('[data-web-shell-tooltip-portal]');
  if (!portal) return;

  let info = portal.querySelector<HTMLElement>('.cm-completionInfo-hover');
  if (!info) {
    info = document.createElement('div');
    info.className =
      'cm-tooltip cm-completionInfo cm-completionInfo-hover cm-completionInfo-right-narrow';
    portal.appendChild(info);
  }
  info.textContent = `${getCompletionInfoTitle(completion)}\n\n${completion.detail}`;
  const hideTimerId = info.dataset['hideTimerId'];
  if (hideTimerId) {
    window.clearTimeout(Number(hideTimerId));
    delete info.dataset['hideTimerId'];
  }

  const infoRect = info.getBoundingClientRect();
  const offsetX = 18;
  const offsetY = 12;
  const padding = 12;
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const preferredLeft = event.clientX + offsetX;
  const left =
    preferredLeft + infoRect.width + padding > viewportWidth
      ? Math.max(padding, event.clientX - infoRect.width - offsetX)
      : preferredLeft;
  const top = Math.min(
    Math.max(padding, event.clientY + offsetY),
    Math.max(padding, viewportHeight - infoRect.height - padding),
  );

  info.style.position = 'fixed';
  info.style.left = `${left}px`;
  info.style.top = `${top}px`;
  info.style.right = 'auto';
  info.style.bottom = 'auto';
}

function scheduleClearCompletionHoverInfo(portal: Element) {
  const info = portal.querySelector<HTMLElement>('.cm-completionInfo-hover');
  if (!info) return;
  const timerId = window.setTimeout(() => {
    info.remove();
  }, 180);
  info.dataset['hideTimerId'] = String(timerId);
  info.addEventListener(
    'mouseenter',
    () => {
      window.clearTimeout(timerId);
      delete info.dataset['hideTimerId'];
    },
    { once: true },
  );
  info.addEventListener(
    'mouseleave',
    () => {
      info.remove();
    },
    { once: true },
  );
}

// 【補足】CodeMirror の補完項目の addToOptions 用レンダラー（【推測】useComposerCore 内の
// autocompletion 設定から使われる）。目に見えないアンカー要素を返し、queueMicrotask で
// DOM 挿入後に親 <li> を探してマウスイベントを一度だけ登録する（data 属性で二重登録防止）。
function renderCompletionHoverInfo(completion: Completion): HTMLElement | null {
  if (!completion.detail || !hasCommandHoverInfo(completion)) return null;
  const anchor = document.createElement('span');
  anchor.className = 'cm-command-hover-info-anchor';
  anchor.setAttribute('aria-hidden', 'true');
  queueMicrotask(() => {
    const option = anchor.closest('li');
    if (!option || option.hasAttribute('data-web-shell-hover-info')) return;
    option.setAttribute('data-web-shell-hover-info', 'true');
    option.addEventListener('mouseenter', (event) => {
      showCompletionHoverInfo(anchor, completion, event);
    });
    option.addEventListener('mouseleave', () => {
      const portal = anchor.closest('[data-web-shell-tooltip-portal]');
      if (portal) scheduleClearCompletionHoverInfo(portal);
    });
  });
  return anchor;
}

// ---- Tag serialization (shared) ----
// ---- タグのシリアライズ（共通処理） ----
// 【補足】タグ（ファイル参照などのチップ）をプロンプト本文の文字列表現に変換する処理群。
// 上部タグは本文の前に改行区切りで連結し、インラインタグは本文中の位置を置き換える。

export function serializeComposerTag(tag: WebShellComposerTag): string {
  return getComposerTagSerialized(tag);
}

function serializeComposerTags(tags: readonly WebShellComposerTag[]): string {
  return tags.map(serializeComposerTag).join('\n');
}

export function buildComposerPrompt(
  text: string,
  tags: readonly WebShellComposerTag[],
): string {
  const tagText = serializeComposerTags(tags);
  if (!tagText) return text;
  if (!text) return tagText;
  return `${tagText}\n\n${text}`;
}

export interface InlineTagPlacement {
  start: number;
  end: number;
  tag: WebShellComposerTag;
}

export function buildComposerPromptWithInlineTagPlacements(
  text: string,
  topTags: readonly WebShellComposerTag[],
  inlineTags: readonly InlineTagPlacement[],
): string {
  return buildComposerPrompt(
    replaceInlineTagPlacements(text, inlineTags),
    topTags,
  );
}

// 【補足】本文 text 中の [start, end) 範囲を各インラインタグのシリアライズ文字列で置き換える。
// 範囲外・空範囲は除外し、開始位置順に並べ、前の置換と重なる範囲はスキップする。
// 例: text="see X now", {start:4,end:5,tag} → "see <tagの文字列> now"
export function replaceInlineTagPlacements(
  text: string,
  inlineTags: readonly InlineTagPlacement[],
): string {
  const placements = inlineTags
    .filter(
      (placement) =>
        placement.start >= 0 &&
        placement.end > placement.start &&
        placement.end <= text.length,
    )
    .slice()
    .sort((left, right) => left.start - right.start);
  if (placements.length === 0) return text;

  let cursor = 0;
  const parts: string[] = [];
  for (const placement of placements) {
    if (placement.start < cursor) continue;
    parts.push(text.slice(cursor, placement.start));
    parts.push(serializeComposerTag(placement.tag));
    cursor = placement.end;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

// ---- Inline tag CodeMirror extension (shared) ----
// ---- インラインタグ用の CodeMirror 拡張（共通処理） ----
// 【補足】本文中のタグは「置換デコレーション（Decoration.replace）」で表現する。ドキュメント上は
// プレースホルダー文字列の範囲 [from, to) があり、表示上はその範囲がチップ（ComposerTagWidget）に
// 置き換わる。範囲は StateField（inlineComposerTagField）で管理し、StateEffect で追加・削除する。

interface InlineTagRange {
  from: number;
  to: number;
  tag: InlineComposerTag;
}

interface InlineTagDecorationSpec {
  tag: InlineComposerTag;
}

// 【補足】公開タグ型に、表示専用の内部プロパティ（アイコン URL・カスタム描画・ツールチップ・クリック
// ハンドラ）を交差型（&）で足した型。外部に返すときは toPublicComposerTag() でこれらを取り除く。
type InlineComposerTag = WebShellComposerTag & {
  iconUrl?: string;
  renderContent?: ComposerTagRenderer;
  tooltip?: ReactNode;
  tooltipText?: string;
  onClick?: ComposerTagClickHandler;
};

function toPublicComposerTag(tag: InlineComposerTag): WebShellComposerTag {
  const publicTag = { ...tag };
  delete publicTag.iconUrl;
  delete publicTag.renderContent;
  delete publicTag.tooltip;
  delete publicTag.tooltipText;
  delete publicTag.onClick;
  return publicTag;
}

// 【補足】StateEffect は CodeMirror のトランザクションに載せる「状態変更の指示」。
// add: タグ範囲を追加 / remove: predicate に一致するタグを削除 / clear: 全タグ削除。
// inlineComposerTagField の update() がこれらを解釈する。
export const addInlineTagEffect = StateEffect.define<InlineTagRange>({
  map: (value) => value,
});
export const removeInlineTagEffect = StateEffect.define<{
  predicate?: (tag: WebShellComposerTag) => boolean;
}>();
export const clearInlineTagsEffect = StateEffect.define<void>();

// 【補足】タグ削除の変更を適用した後に残る本文が空白だけなら、ドキュメント全体を空にする変更へ
// 差し替える（余分な空白・改行が残らないようにするため）。
function normalizeInlineTagRemovalChanges(
  view: EditorView,
  changes: Array<{ from: number; to: number; insert: string }>,
) {
  let remaining = view.state.doc.toString();
  for (const change of changes.slice().reverse()) {
    remaining = remaining.slice(0, change.from) + remaining.slice(change.to);
  }
  return remaining.trim().length === 0
    ? [{ from: 0, to: view.state.doc.length, insert: '' }]
    : changes;
}

let nextComposerTagTooltipId = 0;

// Root.unmount() flushes pending sync work across ALL roots (#12826). Callers
// pass the roots they captured before nulling the widget fields, so a fresh
// root created by a later re-render is never unmounted here.
//
// 日本語
// Root.unmount() は全ルートにまたがって保留中の同期処理をフラッシュしてしまう（#12826）。
// 呼び出し側はウィジェットのフィールドを null にする前に取得したルートを渡すので、
// 後の再描画で作られた新しいルートがここでアンマウントされることはない。
// 【補足】queueMicrotask で現在の処理（CodeMirror の更新サイクル等）が終わってからアンマウントする。
function deferComposerTagRootUnmount(
  contentRoot: Root | null,
  tooltipRoot: Root | null,
): void {
  queueMicrotask(() => {
    contentRoot?.unmount();
    tooltipRoot?.unmount();
  });
}

// 【補足】インラインタグを「チップ」として描画する CodeMirror ウィジェット。
// - eq(): 同一内容なら DOM を再生成せず再利用させる（CodeMirror が差分更新時に呼ぶ）。
// - toDOM(): チップ要素を組み立てる。カスタム描画（renderContent）やツールチップは
//   React の createRoot で個別にマウントし、destroy() で遅延アンマウントする。
// - removable でなければ × ボタンを付けない。onClick があればキーボード操作可能なボタンにする。
class ComposerTagWidget extends WidgetType {
  private contentRoot: Root | null = null;
  private tooltipRoot: Root | null = null;

  constructor(private readonly tag: InlineComposerTag) {
    super();
  }

  eq(other: ComposerTagWidget): boolean {
    return (
      this.tag.id === other.tag.id &&
      this.tag.label === other.tag.label &&
      this.tag.value === other.tag.value &&
      this.tag.kind === other.tag.kind &&
      this.tag.icon === other.tag.icon &&
      this.tag.serialized === other.tag.serialized &&
      this.tag.removable === other.tag.removable &&
      this.tag.iconUrl === other.tag.iconUrl &&
      this.tag.renderContent === other.tag.renderContent &&
      this.tag.tooltip === other.tag.tooltip &&
      this.tag.tooltipText === other.tag.tooltipText &&
      this.tag.onClick === other.tag.onClick
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const chip = document.createElement('span');
    const publicTag = toPublicComposerTag(this.tag);
    chip.style.cssText =
      'position:relative;display:inline-flex;align-items:center;max-width:min(44ch,100%);min-height:20px;margin:0 0.25ch;border:1px solid var(--border);border-radius:4px;background:var(--secondary);color:var(--foreground);font-family:var(--font-mono,monospace);font-size:12px;line-height:1.2;vertical-align:baseline;';
    if (this.tag.onClick) {
      chip.setAttribute('role', 'button');
      chip.tabIndex = 0;
      chip.style.cursor = 'pointer';
      chip.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      chip.addEventListener('mousedown', (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      chip.addEventListener('click', (event) => {
        event.stopPropagation();
        this.tag.onClick?.({
          tag: publicTag,
          placement: 'composer',
          readonly: false,
          anchorRect: chip.getBoundingClientRect(),
        });
      });
      chip.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        this.tag.onClick?.({
          tag: publicTag,
          placement: 'composer',
          readonly: false,
          anchorRect: chip.getBoundingClientRect(),
        });
      });
    }
    const hasCustomTooltip =
      this.tag.tooltip !== undefined && this.tag.tooltip !== null;
    if (isPreviewableFileComposerTag(this.tag)) {
      chip.style.verticalAlign = 'middle';
      chip.style.background = 'var(--chat-editor-bg-primary)';
      chip.style.borderRadius = '8px';
      chip.style.minHeight = '28px';
      chip.style.fontFamily = 'var(--font-sans,system-ui,sans-serif)';
      if (!hasCustomTooltip) {
        chip.title = getComposerTagValue(this.tag);
      }
    }
    const rawTagLabel = getComposerTagLabel(this.tag);
    const tagValue = getComposerTagValue(this.tag);
    const tagLabel = this.tag.kind ? '' : rawTagLabel;
    const iconUrl = this.tag.iconUrl ?? getComposerTagIconUrl(this.tag.kind);
    const safeIconUrl =
      iconUrl &&
      (isBuiltinComposerTagIconUrl(iconUrl) || isSafeImageSrc(iconUrl))
        ? iconUrl
        : undefined;
    let customContent: ReactNode | null | undefined;
    try {
      customContent = this.tag.renderContent?.({
        tag: publicTag,
        placement: 'composer',
        readonly: false,
      });
    } catch (error) {
      console.warn('[WebShell] inline tag renderContent failed', error);
    }

    let renderedCustomContent = false;
    if (customContent !== undefined && customContent !== null) {
      const content = document.createElement('span');
      content.style.cssText =
        'display:inline-flex;align-items:center;min-width:0;max-width:100%;';
      try {
        this.contentRoot = createRoot(content);
        this.contentRoot.render(customContent);
        chip.appendChild(content);
        renderedCustomContent = true;
      } catch (error) {
        const contentRoot = this.contentRoot;
        this.contentRoot = null;
        deferComposerTagRootUnmount(contentRoot, null);
        console.warn('[WebShell] inline tag renderContent failed', error);
      }
    }

    if (
      !renderedCustomContent &&
      isPreviewableFileComposerTag(this.tag) &&
      !this.tag.icon &&
      safeIconUrl === getComposerTagIconUrl('file')
    ) {
      const icon = document.createElement('span');
      icon.style.cssText =
        'display:inline-flex;width:16px;height:16px;flex:0 0 auto;margin-left:8px;color:var(--muted-foreground);';
      icon.setAttribute('aria-hidden', 'true');
      this.contentRoot = createRoot(icon);
      this.contentRoot.render(
        createElement(FileTypeIcon, { name: tagValue, size: 16 }),
      );
      chip.appendChild(icon);
    } else if (!renderedCustomContent && safeIconUrl) {
      const icon = document.createElement('span');
      icon.style.cssText =
        'display:block;width:12px;height:12px;flex:0 0 auto;margin-left:7px;background:currentColor;mask:var(--composer-tag-icon-url) center / contain no-repeat;-webkit-mask:var(--composer-tag-icon-url) center / contain no-repeat;';
      icon.style.setProperty(
        '--composer-tag-icon-url',
        cssUrlValue(safeIconUrl),
      );
      chip.appendChild(icon);
    }

    if (!renderedCustomContent) {
      this.appendDefaultContent(chip, tagLabel, tagValue);
    }

    if (this.tag.tooltip !== undefined && this.tag.tooltip !== null) {
      this.appendTooltip(chip, this.tag.tooltip);
    }

    if (this.tag.removable !== false) {
      this.appendRemoveButton(chip, view);
    }

    return chip;
  }

  private appendDefaultContent(
    chip: HTMLElement,
    tagLabel: string,
    tagValue: string,
  ) {
    // The trailing box owns the chip's right edge: the remove button when the
    // tag has one, otherwise the last piece of text, which would sit flush
    // against the border without an inset of its own (issue #11997).
    // 末尾の要素がチップの右端を担う。タグに削除ボタンがあればそのボタン、無ければ最後のテキスト片で、
    // テキストは自前の余白が無いと枠線にくっついてしまう（issue #11997）。
    const rightInset = this.tag.removable === false ? '7px' : '0';

    if (tagLabel) {
      const label = document.createElement('span');
      label.style.cssText = `min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:3px ${tagValue ? '0' : rightInset} 3px 7px;color:var(--agent-blue-500);`;
      label.textContent = tagLabel;
      chip.appendChild(label);
    }

    if (tagValue) {
      const value = document.createElement('span');
      value.style.cssText = `max-width:32ch;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:3px ${rightInset} 3px 0.5ch;color:var(--foreground, #e4e4e4);`;
      value.textContent = tagValue;
      chip.appendChild(value);
    } else if (!tagLabel) {
      const fallback = document.createElement('span');
      fallback.style.cssText = `min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:3px ${rightInset} 3px 7px;color:var(--agent-blue-500);`;
      fallback.textContent = this.tag.id;
      chip.appendChild(fallback);
    }
  }

  private appendTooltip(chip: HTMLElement, tooltip: ReactNode) {
    const tooltipElement = document.createElement('span');
    tooltipElement.setAttribute('role', 'tooltip');
    tooltipElement.style.cssText =
      'position:absolute;z-index:calc(var(--web-shell-tooltip-z-index,1000) + 1);top:calc(100% + 6px);left:0;display:none;min-width:160px;max-width:min(320px,80vw);padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--background);box-shadow:0 8px 24px rgba(0,0,0,0.18);color:var(--foreground);font-family:var(--font-sans,system-ui,sans-serif);font-size:12px;line-height:1.5;white-space:normal;';
    try {
      this.tooltipRoot = createRoot(tooltipElement);
      this.tooltipRoot.render(tooltip);
      chip.appendChild(tooltipElement);
      tooltipElement.id = `composer-tag-tooltip-${++nextComposerTagTooltipId}`;
      chip.setAttribute('aria-describedby', tooltipElement.id);
    } catch (error) {
      const tooltipRoot = this.tooltipRoot;
      this.tooltipRoot = null;
      deferComposerTagRootUnmount(null, tooltipRoot);
      if (this.tag.tooltipText) {
        chip.title = this.tag.tooltipText;
      }
      console.warn('[WebShell] inline tag tooltip render failed', error);
      return;
    }
    const show = () => {
      tooltipElement.style.display = 'block';
    };
    const hide = () => {
      tooltipElement.style.display = 'none';
    };
    chip.addEventListener('mouseenter', show);
    chip.addEventListener('mouseleave', hide);
    chip.addEventListener('focusin', show);
    chip.addEventListener('focusout', hide);
  }

  private appendRemoveButton(chip: HTMLElement, view: EditorView) {
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.setAttribute(
      'aria-label',
      `Remove ${getComposerTagDisplay(this.tag)}`,
    );
    remove.style.cssText =
      'flex:0 0 auto;width:22px;height:22px;padding:0;border:0;background:transparent;color:var(--muted-foreground);font:inherit;line-height:22px;cursor:pointer;';
    remove.textContent = '×';
    remove.addEventListener('mousedown', (event) => event.preventDefault());
    remove.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.stopPropagation();
        return;
      }
      if (event.key !== 'Backspace' && event.key !== 'Delete') return;
      event.preventDefault();
      event.stopPropagation();
      remove.click();
    });
    remove.addEventListener('click', (event) => {
      event.stopPropagation();
      const changes: Array<{ from: number; to: number; insert: string }> = [];
      view.state
        .field(inlineComposerTagField)
        .between(0, view.state.doc.length, (from, to, value) => {
          const tag = (value.spec as Partial<InlineTagDecorationSpec>).tag;
          if (tag?.id === this.tag.id && tag.removable !== false) {
            changes.push({ from, to, insert: '' });
          }
        });
      if (changes.length === 0) return;
      view.dispatch({
        changes: normalizeInlineTagRemovalChanges(view, changes),
        effects: removeInlineTagEffect.of({
          predicate: (tag) => tag.id === this.tag.id,
        }),
        scrollIntoView: true,
      });
      view.focus();
    });
    remove.addEventListener('mouseenter', () => {
      remove.style.color = 'var(--error-color)';
    });
    remove.addEventListener('mouseleave', () => {
      remove.style.color = 'var(--muted-foreground)';
    });
    chip.appendChild(remove);
  }

  destroy() {
    const contentRoot = this.contentRoot;
    const tooltipRoot = this.tooltipRoot;
    this.contentRoot = null;
    this.tooltipRoot = null;
    if (!contentRoot && !tooltipRoot) return;
    // WidgetType.destroy() runs inside CodeMirror's update cycle, so the
    // unmount has to leave that cycle before React flushes sync work.
    // WidgetType.destroy() は CodeMirror の更新サイクル内で実行されるため、React が同期処理を
    // フラッシュする前に、アンマウントはそのサイクルの外へ出す必要がある。
    deferComposerTagRootUnmount(contentRoot, tooltipRoot);
  }

  ignoreEvent(): boolean {
    return false;
  }
}

function createInlineTagDecoration(range: InlineTagRange) {
  const spec = {
    widget: new ComposerTagWidget(range.tag),
    inclusive: false,
    tag: range.tag,
  };
  return Decoration.replace(spec).range(range.from, range.to);
}

// 【補足】インラインタグのデコレーション集合を保持する StateField。
// update(): 文書変更に合わせて位置を map（追従）し、各 effect を適用する。
// provide: デコレーションとして表示させ、atomicRanges でカーソルがチップ内部に入らず
// 1 文字のように扱われる（Backspace で丸ごと消える）ようにする。
const inlineComposerTagField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(tags, tr) {
    let next = tags.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(addInlineTagEffect)) {
        next = next.update({ add: [createInlineTagDecoration(effect.value)] });
      } else if (effect.is(removeInlineTagEffect)) {
        next = next.update({
          filter: (_from, _to, value) => {
            const tag = (value.spec as Partial<InlineTagDecorationSpec>).tag;
            if (!tag) return true;
            return effect.value.predicate ? !effect.value.predicate(tag) : true;
          },
        });
      } else if (effect.is(clearInlineTagsEffect)) {
        next = Decoration.none;
      }
    }
    return next;
  },
  provide: (field) => [
    EditorView.decorations.from(field),
    EditorView.atomicRanges.of((view) => view.state.field(field)),
  ],
});

export function getInlineComposerTags(view: EditorView): WebShellComposerTag[] {
  const tags: WebShellComposerTag[] = [];
  const inlineTags = view.state.field(inlineComposerTagField, false);
  inlineTags?.between(0, view.state.doc.length, (_from, _to, value) => {
    const tag = (value.spec as Partial<InlineTagDecorationSpec>).tag;
    if (tag) tags.push(toPublicComposerTag(tag));
  });
  return tags;
}

function hasInlineComposerTags(view: EditorView): boolean {
  const tags = view.state.field(inlineComposerTagField, false);
  if (!tags) return false;
  let hasTags = false;
  tags.between(0, view.state.doc.length, () => {
    hasTags = true;
    return false;
  });
  return hasTags;
}

function getInlineComposerTagPlacements(
  view: EditorView,
): InlineTagPlacement[] {
  const placements: InlineTagPlacement[] = [];
  view.state
    .field(inlineComposerTagField)
    .between(0, view.state.doc.length, (from, to, value) => {
      const tag = (value.spec as Partial<InlineTagDecorationSpec>).tag;
      if (tag) {
        placements.push({
          start: from,
          end: to,
          tag: toPublicComposerTag(tag),
        });
      }
    });
  return placements;
}

// ---- EditorHandle type (shared) ----
// ---- EditorHandle 型（共通） ----
// 【補足】親コンポーネント（ChatEditor など）が ref 経由でエディタを操作するための命令的 API。
// 公開 API の WebShellComposerApi に、本文クリア・フォーカス・添付復元などを追加している。

export interface EditorHandle extends WebShellComposerApi {
  clearText(): void;
  focus(): void;
  getText(): string;
  hasAttachments(): boolean;
  hasInput(): boolean;
  retryLast(): void;
  restoreImages(images: readonly PromptImage[]): void;
  restoreFiles(files: readonly PromptFile[]): void;
  restoreInputAnnotations?(
    inputAnnotations: readonly DaemonInputAnnotation[],
  ): void;
}

// ---- Compartments (shared) ----
// ---- コンパートメント（共通） ----
// 【補足】Compartment は CodeMirror の拡張の一部を後から差し替えるための入れ物。
// 編集可否・プレースホルダー・フォローアップのゴーストテキストを、エディタを作り直さずに
// reconfigure で切り替えるために使う。

export const editableCompartment = new Compartment();
export const placeholderCompartment = new Compartment();
export const followupGhostCompartment = new Compartment();

// 【補足】フォローアップ提案（次に送りそうな文の候補）を、現在の入力の続きとして使えるか判定する。
// 入力が空なら提案全体、入力が提案の先頭一致なら提案全体、それ以外は null。
// getFollowupRemainder() は入力済み部分を除いた残り（ゴースト表示する部分）を返す。
export function getFollowupCompletion(
  text: string,
  suggestion: string | null | undefined,
): string | null {
  if (!suggestion) return null;
  if (text.length === 0) return suggestion;
  return suggestion.startsWith(text) ? suggestion : null;
}

function getFollowupRemainder(
  text: string,
  suggestion: string | null | undefined,
): string | null {
  const completion = getFollowupCompletion(text, suggestion);
  if (!completion || text.length === 0) return null;
  const remainder = completion.slice(text.length);
  return remainder.length > 0 ? remainder : null;
}

/**
 * Line-aware caret target for the touch editing-row direction keys. Right
 * steps a whole grapheme (never inside a surrogate pair); Up/Down move between
 * the given displayed lines (visual wrap included when measured), holding the
 * preferred grapheme column across a vertical run and clamping it to shorter
 * lines; leaving the first/last line clamps to the document start/end, matching
 * native textarea behavior.
 *
 * 日本語
 * タッチ端末の編集行にある方向キー用の、行を意識したキャレット移動先を計算する。
 * Right は書記素（grapheme）1 つ分進む（サロゲートペアの途中には止まらない）。Up/Down は
 * 与えられた表示行（計測済みなら折り返し行も含む）の間を移動し、縦移動が続く間は希望する
 * 書記素列（preferred column）を保ち、短い行ではその長さに丸める。先頭行より上・最終行より下へ
 * 出ようとすると文書の先頭・末尾に移動し、ネイティブの textarea と同じ挙動になる。
 */
export function computeCaretTarget(
  text: string,
  start: number,
  end: number,
  direction: 'up' | 'down' | 'right',
  lineStarts: number[] = logicalLineStarts(text),
  preferredColumn?: number,
  selectionDirection?: HTMLTextAreaElement['selectionDirection'],
): number {
  if (direction === 'right') {
    return start === end ? nextGraphemeBoundary(text, end) : end;
  }
  const caret = selectionDirection === 'backward' ? start : end;
  const index = lineIndexAt(lineStarts, caret);
  const column =
    preferredColumn ?? caretGraphemeColumn(text, caret, lineStarts);
  const target = index + (direction === 'up' ? -1 : 1);
  if (target < 0) return 0;
  if (target >= lineStarts.length) return text.length;
  const targetStart = lineStarts[target];
  const targetEnd = lineContentEnd(text, lineStarts, target);
  return offsetAtGraphemeColumn(text, targetStart, targetEnd, column);
}

// 【補足】入力注釈（DaemonInputAnnotation: 本文中の範囲に付いたメタ情報）を、本文が
// previousText → nextText に変わった後の位置へ写し替える。
// 1. 新本文が「何か + 改行 + 旧本文」なら、前に挿入された分だけ全体をずらす。
// 2. それ以外は共通の先頭・末尾を求めて変更区間 [from, previousTo) を特定し、
//    変更区間より後ろの注釈はずらし、変更区間と重なる注釈は捨てる。
// 3. 写し替え後の範囲の文字列が注釈の text と一致しなければ捨てる（安全側に倒す）。
export function mapRestoredInputAnnotationsAfterTextChange(
  annotations: readonly DaemonInputAnnotation[],
  previousText: string,
  nextText: string,
): DaemonInputAnnotation[] {
  if (previousText === nextText) return [...annotations];
  if (previousText && nextText.endsWith(`\n${previousText}`)) {
    const offset = nextText.length - previousText.length;
    return annotations.map((annotation) => ({
      ...annotation,
      start: annotation.start + offset,
      end: annotation.end + offset,
    }));
  }

  let from = 0;
  while (
    from < previousText.length &&
    from < nextText.length &&
    previousText[from] === nextText[from]
  ) {
    from += 1;
  }
  let previousTo = previousText.length;
  let nextTo = nextText.length;
  while (
    previousTo > from &&
    nextTo > from &&
    previousText[previousTo - 1] === nextText[nextTo - 1]
  ) {
    previousTo -= 1;
    nextTo -= 1;
  }
  const delta = nextTo - previousTo;

  return annotations.flatMap((annotation) => {
    let start = annotation.start;
    let end = annotation.end;
    if (previousTo <= start) {
      start += delta;
      end += delta;
    } else if (from < end) {
      return [];
    }
    if (nextText.slice(start, end) !== annotation.text) return [];
    return [{ ...annotation, start, end }];
  });
}

// 【補足】フォローアップ提案の残り部分を、カーソル位置の後ろに薄い文字（ゴーストテキスト）で
// 表示するウィジェット。ignoreEvent() が true なのでクリック等はエディタ側に渡らない。
// createFollowupGhostExtension() は、カーソルが末尾にあり選択が空のときだけ表示する
// ViewPlugin を作る。followupGhostCompartment に入れて提案が変わるたびに差し替える。
class FollowupGhostWidget extends WidgetType {
  constructor(private readonly text: string) {
    super();
  }

  eq(other: FollowupGhostWidget): boolean {
    return this.text === other.text;
  }

  toDOM(): HTMLElement {
    const ghost = document.createElement('span');
    ghost.className = 'cm-followup-ghost';
    ghost.textContent = this.text;
    return ghost;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

function createFollowupGhostExtension(suggestion: string | null) {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;

      constructor(view: EditorView) {
        this.decorations = this.buildDecorations(view);
      }

      update(update: {
        view: EditorView;
        docChanged: boolean;
        selectionSet: boolean;
      }) {
        if (update.docChanged || update.selectionSet) {
          this.decorations = this.buildDecorations(update.view);
        }
      }

      private buildDecorations(view: EditorView): DecorationSet {
        if (!suggestion) return Decoration.none;
        const selection = view.state.selection.main;
        const text = view.state.doc.toString();
        const remainder = getFollowupRemainder(text, suggestion);
        if (!remainder || !selection.empty || selection.head !== text.length) {
          return Decoration.none;
        }
        return Decoration.set([
          Decoration.widget({
            widget: new FollowupGhostWidget(remainder),
            side: 1,
          }).range(text.length),
        ]);
      }
    },
    {
      decorations: (plugin) => plugin.decorations,
    },
  );
}

// ---- Hook options ----
// ---- フックのオプション ----

// 【補足】送信が受理されたときに呼ぶ確定コールバック（下書きのクリアなどを行う）。
// onSubmit の第 4 引数として渡され、送信側が実際に受理したタイミングで呼び出す。
export type ComposerSubmitCommit = () => void;

// 【補足】送信時に onSubmit へ渡す補助情報。
// - retainDraftDuringSessionCreation: 新規セッション作成中も下書きを保持し、割り当てられた
//   セッション ID に下書きを移行するためのラッパー。
// - isCurrentDraft: 送信後に下書きが編集されていないか（＝まだ同じ下書きか）を確認する関数。
// - inputAnnotations: 本文に付いた入力注釈。
export interface ComposerSubmitMetadata {
  retainDraftDuringSessionCreation?: (
    operation: (
      onSessionAllocated: (sessionId: string) => void,
    ) => Promise<unknown>,
  ) => Promise<unknown>;
  isCurrentDraft?: (options?: { allowSessionAssignment?: boolean }) => boolean;
  inputAnnotations?: DaemonInputAnnotation[];
}

// 【補足】useComposerCore() の引数。ChatEditor.tsx が props から組み立てて渡す。
// onSubmit が false を返すと送信は拒否された扱いになり、入力は保持される【推測】。
export interface UseComposerCoreOptions {
  onSubmit: (
    text: string,
    images?: PromptImage[],
    files?: PromptFile[],
    commitAccepted?: ComposerSubmitCommit,
    metadata?: ComposerSubmitMetadata,
  ) => boolean | void;
  /**
   * Awaited before a user-initiated submit (Send button or Enter) reads the
   * draft, so the host can finalize pending input first — e.g. stop voice
   * dictation and insert its final transcript. Submits stay synchronous when
   * it is absent. While it runs, further user submits are ignored and
   * `submitPreparing` is true; a session switch, unmount, or a rejecting
   * finalizer cancels the submit.
   *
   * 日本語
   * ユーザー操作による送信（送信ボタンまたは Enter）が下書きを読み取る前に await される。
   * ホストは保留中の入力を先に確定できる（例: 音声入力を止めて最終的な書き起こしを挿入する）。
   * 指定が無ければ送信は同期のまま。実行中は追加のユーザー送信を無視し、`submitPreparing` が true になる。
   * セッション切り替え、アンマウント、または finalizer の reject で送信は取り消される。
   */
  prepareSubmit?: () => Promise<void>;
  onInputTextChange?: (text: string) => void;
  onCycleMode?: () => void;
  cycleModeOnTab?: boolean;
  onToggleShortcuts?: () => void;
  disabled?: boolean;
  /** Keep the editor editable while rejecting every submit path. （エディタは編集可能なまま、すべての送信経路を拒否する） */
  submitDisabled?: boolean;
  /**
   * Whether the composer may react to FILE drags at all (drag highlight and
   * drop ingestion on the inline image/text lane). `false` leaves paste
   * working but makes attachment drag-and-drop inert. Defaults to `true`.
   *
   * 日本語
   * コンポーザーがファイルのドラッグに反応するかどうか（ドラッグ中のハイライトと、インラインの
   * 画像・テキスト経路でのドロップ取り込み）。`false` だと貼り付けは動くが、添付のドラッグ＆ドロップは
   * 無効になる。既定値は `true`。
   */
  fileDragEnabled?: boolean;
  placeholderText?: string;
  commands: CommandInfo[];
  skills?: SkillInfo[];
  allowEmptySlashMenu?: boolean;
  /** Completes arguments the static subcommand trees cannot (`/send`). （静的なサブコマンド木では補完できない引数を補完する。例: `/send`） */
  slashArgumentCompleter?: SlashArgumentCompleter;
  slashCommandCategoryOrder?: CommandDisplayCategoryOrder;
  autoSubmitSlashCommands?: boolean;
  queuedMessages?: string[];
  onPopQueuedMessages?: () => boolean;
  onClearQueuedMessages?: () => boolean;
  currentMode?: string;
  onFocusFooter?: () => boolean;
  dialogOpen?: boolean;
  followupState?: UseDaemonFollowupSuggestionReturn['followupState'];
  onAcceptFollowup?: UseDaemonFollowupSuggestionReturn['onAcceptFollowup'];
  onDismissFollowup?: UseDaemonFollowupSuggestionReturn['onDismissFollowup'];
  sessionId?: string;
  sessionName?: string;
  composerInput?: WebShellComposerInput;
  composerInputVersion?: number;
  builtinAtProviders?: WebShellBuiltinAtProvidersConfig;
  atProviders?: readonly WebShellAtProvider[];
  atWorkspaceCwd?: string;
  composerScopeKey?: string;
  disableLegacyHistoryFallback?: boolean;
  shellModeEnabled?: boolean;
  attachmentsEnabled?: boolean;
  workspaceFeaturesEnabled?: boolean;
  fileReferenceActions?: AtMentionWorkspaceActions;
  persistFileReferences?: boolean;
  composerTagIcons?: WebShellComposerTagIconMap;
  parseUserMessageContent?: UserMessageContentParser;
  renderComposerTag?: ComposerTagRenderer;
  renderComposerTagTooltip?: ComposerTagRenderer;
  onComposerTagClick?: ComposerTagClickHandler;
  onFileTagClick?: ComposerTagClickHandler;
  onImageIngestionNotice?: (tone: 'warning' | 'error', message: string) => void;
  /**
   * Invoked when the user selects the @ panel's "Upload file" item, with the
   * directory currently being browsed and a callback that re-inserts the
   * removed mention query when the picker closes without an upload. The
   * composer opens a file picker and uploads into that directory. When
   * absent, the upload item is hidden.
   *
   * 日本語
   * @ パネルの「Upload file」項目が選ばれたときに呼ばれる。引数は現在閲覧中のディレクトリと、
   * アップロードせずにピッカーが閉じられた場合に、取り除いたメンションのクエリを入力欄へ戻すコールバック。
   * コンポーザーはファイルピッカーを開き、そのディレクトリへアップロードする。未指定ならこの項目は非表示。
   */
  onFileUploadRequest?: (targetDir: string, restoreQuery?: () => void) => void;
  /**
   * True while a workspace file upload is pending or in flight. Gates
   * submit exactly like the image lane's pending batches, so a prompt cannot
   * go out before the upload's `@file` reference has been inserted.
   *
   * 日本語
   * ワークスペースへのファイルアップロードが保留中または実行中の間 true。画像経路の保留バッチと
   * 同じように送信を止めるので、アップロードの `@file` 参照が挿入される前にプロンプトが送られることはない。
   */
  workspaceUploadBusy?: boolean;
  /** CodeMirror theme extension for the editor view. Each variant provides its own. （エディタビュー用の CodeMirror テーマ拡張。各バリアントが独自に渡す） */
  editorTheme: Parameters<typeof EditorView.theme>[0];
}

// 【補足】下書きの localStorage キー接頭辞。セッション確定済みならセッション ID 単位、
// まだセッションが無い（新規タスク作成前）ならワークスペースのディレクトリ単位で保存する。
// 保存は入力から 2 秒遅延（デバウンス）し、64KiB 超の本文ではカスタム参照の解析を後回しにする。
const SESSION_DRAFT_STORAGE_PREFIX = 'qwen-web-shell-session-draft:';
const PENDING_TASK_DRAFT_STORAGE_PREFIX = 'qwen-web-shell-pending-task-draft:';
const COMPOSER_DRAFT_SAVE_DELAY_MS = 2000;
const DEFER_CUSTOM_DRAFT_REFERENCES_LENGTH = 64 * 1024;

export function getComposerDraftStorageKey(
  sessionId: string | undefined,
  workspaceCwd: string | undefined,
): string | undefined {
  if (sessionId) {
    return `${SESSION_DRAFT_STORAGE_PREFIX}${encodeURIComponent(sessionId)}`;
  }
  if (workspaceCwd) {
    return `${PENDING_TASK_DRAFT_STORAGE_PREFIX}${encodeURIComponent(workspaceCwd)}`;
  }
  return undefined;
}

interface ComposerReferenceDraft {
  text: string;
  inlineTags: InlineTagPlacement[];
  tags: WebShellComposerTag[];
}

type DraftReferenceRange = Pick<InlineTagPlacement, 'start' | 'end'>;

type StoredComposerReferenceDraft = ComposerReferenceDraft & {
  customInlineRanges?: DraftReferenceRange[];
};

export interface PendingComposerDraftReferences {
  draft: StoredComposerReferenceDraft;
  changes?: ChangeDesc;
}

// 【補足】タグ参照付き下書きを localStorage に保存するときの接頭辞（NUL 文字 + バージョン 1）。
// この接頭辞があれば続きを JSON として読み、無ければ素のテキスト下書きとして扱う。
const REFERENCE_DRAFT_PREFIX = '\0qwen-file-draft:1:';

// 【補足】下書き中のインラインタグのうち、範囲が正しく、本文のその範囲がタグのシリアライズ文字列と
// 一致するものだけを残す。allowFiles / allowCustom で file タグとカスタムタグの採否を切り替える。
function validDraftReferences(
  draft: ComposerReferenceDraft,
  allowFiles = true,
  allowCustom = false,
) {
  return draft.inlineTags.filter(
    ({ start, end, tag }) =>
      start >= 0 &&
      end > start &&
      end <= draft.text.length &&
      (tag.kind === 'file' ? allowFiles : allowCustom) &&
      draft.text.slice(start, end) === getComposerTagSerialized(tag),
  );
}

function canRestoreCustomDraftReferences(
  draft: StoredComposerReferenceDraft,
): boolean {
  const ranges = draft.customInlineRanges;
  // CodeMirror normalizes CR line endings before applying decorations.
  // CodeMirror はデコレーションを適用する前に CR の改行を正規化する。
  // 【補足】そのため \r を含む本文では保存時の位置がずれるので、カスタム参照を復元しない。
  return (
    draft.text.length > 0 &&
    (ranges === undefined || (Array.isArray(ranges) && ranges.length > 0)) &&
    !draft.text.includes('\r')
  );
}

// 【補足】下書き本文をホスト提供のパーサー（parseUserMessageContent）で解析し、file 以外の
// カスタムタグの位置を再構成する。保存済みの範囲（customInlineRanges）があればそれと一致する
// ものだけ採用し、file 参照と重なるものは除外する。
function getCustomDraftReferences(
  draft: StoredComposerReferenceDraft,
  parser: UserMessageContentParser,
): InlineTagPlacement[] {
  const parts = parseUserMessageContentSafely(
    draft.text,
    parser,
    '[WebShell] failed to parse composer draft content',
    { requireSourcePreservation: true },
  );
  if (!parts) return [];

  const fileReferences = validDraftReferences(draft);
  const ranges = draft.customInlineRanges?.flatMap((range) =>
    Number.isInteger(range?.start) && Number.isInteger(range?.end)
      ? [`${range.start}:${range.end}`]
      : [],
  );
  const knownRanges = ranges && new Set(ranges);
  const inlineTags: InlineTagPlacement[] = [];
  let end = 0;
  for (const part of parts) {
    const start = end;
    end +=
      part.type === 'text'
        ? part.text.length
        : getComposerTagSerialized(part.tag).length;
    if (part.type !== 'tag' || part.tag.kind === 'file' || end === start)
      continue;
    if (knownRanges && !knownRanges.has(`${start}:${end}`)) continue;
    if (fileReferences.some((file) => file.start < end && file.end > start))
      continue;
    inlineTags.push({ start, end, tag: part.tag });
  }
  return inlineTags;
}

// 【補足】保留中の下書き参照の範囲を、その後のエディタ変更（ChangeDesc）に合わせて写し替える。
// ジェネリクス <T extends ...> は Java の境界付き型パラメータと同様。写し替え後の文字列が
// 元と一致しない（参照部分が編集された）場合は空配列を返して破棄する。
function mapPendingDraftRange<T extends DraftReferenceRange>(
  range: T,
  pending: PendingComposerDraftReferences,
  text: string,
): T[] {
  if (
    !Number.isInteger(range?.start) ||
    !Number.isInteger(range?.end) ||
    range.start < 0 ||
    range.end <= range.start ||
    range.end > pending.draft.text.length
  ) {
    return [];
  }
  const changes = pending.changes;
  if (!changes) return [range];
  const start = changes.mapPos(range.start, 1);
  const end = changes.mapPos(range.end, -1);
  return end > start &&
    text.slice(start, end) === pending.draft.text.slice(range.start, range.end)
    ? [{ ...range, start, end }]
    : [];
}

// 【補足】インラインの file 参照を本文から取り除き、上部タグ（tags）へ移す（id で重複排除）。
// インライン配置を扱えない表示モードで下書きを読み込むときに使う（moveInlineToTop）。
function hoistInlineDraftReferences(
  draft: ComposerReferenceDraft,
): ComposerReferenceDraft {
  if (draft.inlineTags.length === 0) return draft;
  const inlineTags = validDraftReferences(draft);
  let nextText = draft.text;
  for (const { start, end } of [...inlineTags].sort(
    (a, b) => b.start - a.start,
  ))
    nextText = nextText.slice(0, start) + nextText.slice(end);
  return {
    text: nextText,
    inlineTags: [],
    tags: [
      ...new Map(
        [...draft.tags, ...inlineTags.map(({ tag }) => tag)].map((tag) => [
          tag.id,
          tag,
        ]),
      ).values(),
    ],
  };
}

// 【補足】下書きの読み込み。優先順位は
// 1. 同じキーの共有下書きセッション（composer-draft-session.ts、メモリ上）
// 2. localStorage（接頭辞付きなら JSON を検証して復元、file 以外のインラインタグは捨てる）
// 3. 素のテキスト
// localStorage が使えない環境（プライベートブラウズ等）での例外は null として扱う。
function loadComposerDraftData(
  storageKey: string | undefined,
  moveInlineToTop = false,
): StoredComposerReferenceDraft | null {
  if (!storageKey) return null;
  const shared = findComposerDraftSession(storageKey)?.content;
  if (shared)
    return moveInlineToTop ? hoistInlineDraftReferences(shared) : shared;
  try {
    const text = localStorage.getItem(storageKey);
    if (text === null) return null;
    if (text.startsWith(REFERENCE_DRAFT_PREFIX)) {
      const saved = JSON.parse(text.slice(REFERENCE_DRAFT_PREFIX.length));
      if (
        typeof saved.text === 'string' &&
        Array.isArray(saved.inlineTags) &&
        saved.inlineTags.every(
          (placement: InlineTagPlacement) =>
            placement &&
            Number.isInteger(placement.start) &&
            Number.isInteger(placement.end) &&
            isValidComposerTag(placement.tag),
        ) &&
        Array.isArray(saved.tags) &&
        saved.tags.every(isValidComposerTag)
      ) {
        const draft: StoredComposerReferenceDraft = {
          ...saved,
          inlineTags: saved.inlineTags.filter(
            ({ tag }: InlineTagPlacement) => tag.kind === 'file',
          ),
        };
        return moveInlineToTop ? hoistInlineDraftReferences(draft) : draft;
      }
    }
    return { text, inlineTags: [], tags: [] };
  } catch {
    return null;
  }
}

function loadComposerDraft(storageKey: string | undefined): string | null {
  return loadComposerDraftData(storageKey)?.text ?? null;
}

function saveComposerDraft(
  storageKey: string | undefined,
  text: string,
  references?: Omit<StoredComposerReferenceDraft, 'text'>,
): void {
  if (!storageKey) return;
  try {
    if (
      references &&
      (references.inlineTags.length ||
        references.tags.length ||
        (text && references.customInlineRanges))
    ) {
      localStorage.setItem(
        storageKey,
        REFERENCE_DRAFT_PREFIX + JSON.stringify({ text, ...references }),
      );
    } else if (text) {
      localStorage.setItem(storageKey, text);
    } else {
      localStorage.removeItem(storageKey);
    }
  } catch {
    // Ignore storage failures in private browsing or restricted contexts.
    // プライベートブラウズや制限された環境でのストレージ失敗は無視する。
  }
}

// 【補足】送信時点の編集回数を記録し、「その後に下書きが編集されておらず、保留中の添付バッチも
// 無いか」を返す関数（ガード）を返す。クロージャで edits を捕捉している点に注意。
export function captureComposerDraftGuard(storageKey: string | undefined) {
  const edits = storageKey ? composerDraftEdits.get(storageKey) : undefined;
  return () =>
    (!storageKey || composerDraftEdits.get(storageKey) === edits) &&
    !findComposerDraftSession(storageKey)?.pendingBatches;
}

// 【補足】保存済み下書きが text と一致する場合だけ、下書き本文・添付・共有セッション内容を消す。
// 送信後にユーザーが新たに入力した下書きを誤って消さないための条件付きクリア。
export function clearComposerDraftIfMatches(
  storageKey: string | undefined,
  text: string,
): void {
  if (!storageKey) return;
  if ((loadComposerDraft(storageKey) ?? '') === text) {
    saveComposerDraft(storageKey, '');
    markComposerDraftEdited(storageKey);
    const shared = findComposerDraftSession(storageKey);
    if (shared) shared.setAttachments(EMPTY_ATTACHMENTS, true);
    else void createComposerDraftAttachmentStore()?.delete(storageKey);
    shared?.setContent({
      text: '',
      inlineTags: [],
      tags: [],
      inputAnnotations: [],
    });
  }
}

// 【補足】入力履歴のインクリメンタル検索 UI（Ctrl+R 相当【推測】）の状態と操作関数。
export interface SearchState {
  searchMode: boolean;
  searchQuery: string;
  searchMatches: string[];
  searchActiveIndex: number;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  searchUiRef: React.RefObject<HTMLDivElement | null>;
  openHistorySearch: () => void;
  closeSearch: (restoreDraft: boolean, keepFocus?: boolean) => void;
  submitSearchMatch: (match: string) => void;
  restoreSearchMatch?: (match: string) => void;
  handleSearchKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => void;
  handleSearchInput: (e: React.ChangeEvent<HTMLInputElement>) => void;
  handleSearchCompositionEnd: (
    e: React.CompositionEvent<HTMLInputElement>,
  ) => void;
}

export interface SlashMenuState extends SlashCommandCompletionResult {
  selectedIndex: number;
}

// 【補足】スラッシュメニュー状態の浅い比較。items 配列は要素ごとにキーを比較する。
// 同値なら setState しないことで不要な再描画を避けるために使う。
function shallowEqualSlashMenu(
  current: SlashMenuState | null,
  next: SlashMenuState | null,
): boolean {
  if (current === next) return true;
  if (!current || !next) return false;
  const keys = Object.keys(current) as Array<keyof SlashMenuState>;
  return (
    keys.length === Object.keys(next).length &&
    keys.every((key) => {
      if (key !== 'items') return Object.is(current[key], next[key]);
      return (
        current.items.length === next.items.length &&
        current.items.every((item, index) => {
          const nextItem = next.items[index];
          if (!nextItem) return false;
          const itemKeys = Object.keys(item) as Array<keyof typeof item>;
          return (
            itemKeys.length === Object.keys(nextItem).length &&
            itemKeys.every((itemKey) =>
              Object.is(item[itemKey], nextItem[itemKey]),
            )
          );
        })
      );
    })
  );
}

type MultilineHistoryBoundary = 'editor' | 'handled' | 'history';

// Arrow paging needs both the browse flag (cleared on edits) and an armed index.
// 矢印キーによる履歴送りには、閲覧中フラグ（編集でクリアされる）と有効な履歴インデックスの両方が必要。
// 【補足】複数行入力で上下キーが押されたとき、どこが処理すべきかを返す。
// 'editor' = CodeMirror に任せて行移動 / 'handled' = ここでカーソルを先頭・末尾に寄せて処理済み /
// 'history' = 入力履歴をたどる。先頭行で↑を押すとまず文頭へ、もう一度押すと履歴へ進む。
function handleMultilineHistoryBoundary(
  view: EditorView,
  direction: 'up' | 'down',
  isPagingHistory: boolean,
): MultilineHistoryBoundary {
  const doc = view.state.doc;
  const selection = view.state.selection.main;
  if (!selection.empty) return 'editor';
  if (isPagingHistory && doc.lines === 1) return 'history';

  const head = selection.head;
  const caret = view.coordsAtPos(head, selection.assoc < 0 ? -1 : 1);
  // Bidi visual sides may lie inside the logical line; compare vertical rows.
  // 双方向テキスト（Bidi）では視覚上の端が論理行の内側にあり得るので、縦方向の行（座標）で比較する。
  const sharesRowWith = (edge: number) => {
    if (!caret) return doc.lineAt(head).number === doc.lineAt(edge).number;
    const bounds = view.coordsAtPos(edge);
    return (
      bounds !== null && caret.top < bounds.bottom && bounds.top < caret.bottom
    );
  };
  const onFirstRow = sharesRowWith(0);
  const onLastRow = sharesRowWith(doc.length);
  if (doc.lines === 1 && onFirstRow && onLastRow) return 'history';

  // Let CodeMirror move between visual rows, including soft wraps. Once the
  // cursor is on the edge row, one more arrow key snaps to the true edge;
  // the next press can browse prompt history instead of feeling stuck.
  // 視覚上の行（ソフト折り返しを含む）間の移動は CodeMirror に任せる。カーソルが端の行に来たら、
  // もう一度矢印キーを押すと本当の端（文頭・文末）へ移動し、その次の押下でプロンプト履歴をたどれる。
  // こうすることで「キーが効かない」ように感じさせない。
  if (direction === 'up') {
    if (!onFirstRow) return 'editor';
    if (head > 0) {
      view.dispatch({
        selection: { anchor: 0 },
        scrollIntoView: true,
      });
      return 'handled';
    }
    return 'history';
  }

  if (!onLastRow) return 'editor';
  if (head < doc.length) {
    view.dispatch({
      selection: { anchor: doc.length },
      scrollIntoView: true,
    });
    return 'handled';
  }
  return 'history';
}

/**
 * Editor backend for touch devices: instead of a CodeMirror EditorView, the
 * composer renders a plain controlled `<textarea>` wired to these fields.
 * Mobile virtual keyboards and IMEs interact poorly with CodeMirror's
 * contenteditable (see #5958), while a native textarea gets the platform's
 * full input stack for free. Null on desktop.
 *
 * 日本語
 * タッチ端末向けのエディタバックエンド。CodeMirror の EditorView の代わりに、コンポーザーは
 * これらのフィールドに接続した素の制御された（controlled）`<textarea>` を描画する。
 * モバイルの仮想キーボードや IME は CodeMirror の contenteditable と相性が悪い（#5958 参照）が、
 * ネイティブの textarea ならプラットフォームの入力機能一式をそのまま使える。デスクトップでは null。
 */
export interface MobileComposerBackend {
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  expandedTextareaRef: React.RefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => void;
  onSelect?: (event: React.SyntheticEvent<HTMLTextAreaElement>) => void;
  onKeyDown?: (event: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  onBlur: (
    event?: React.FocusEvent<HTMLTextAreaElement>,
    options?: { keepSlashMenu?: boolean },
  ) => void;
  placeholder: string;
}

export interface ComposerImageTransferHandlers {
  onPasteCapture: ClipboardEventHandler<HTMLDivElement | HTMLTextAreaElement>;
  onDragEnterCapture: DragEventHandler<HTMLDivElement>;
  onDragOverCapture: DragEventHandler<HTMLDivElement>;
  onDragLeaveCapture: DragEventHandler<HTMLDivElement>;
  onDropCapture: DragEventHandler<HTMLDivElement>;
}

// 【補足】画像・ファイル取り込みの「レーン」。貼り付け/ドロップごとのバッチを tail の Promise に
// 直列に連結して順番通りに処理する。generation は世代番号で、セッション切り替え等でレーンを
// 作り直したとき古いバッチの結果を捨てるために使う。activeReaders は中断用に保持する FileReader。
interface ImageIngestionLane {
  generation: number;
  tail: Promise<void>;
  pendingBatches: number;
  activeReaders: Set<FileReader>;
}

function createImageIngestionLane(generation: number): ImageIngestionLane {
  return {
    generation,
    tail: Promise.resolve(),
    pendingBatches: 0,
    activeReaders: new Set(),
  };
}

// 【補足】モバイル textarea 用の ref を作る。要素が差し替わるとき、前の要素に付けていた
// キャレット計測用のミラー要素（touchCaret.ts の discardMirror）を破棄する。
function createComposerMirrorRef(
  textareaRef: React.MutableRefObject<HTMLTextAreaElement | null>,
  hosts: React.MutableRefObject<Set<HTMLTextAreaElement>>,
): React.RefCallback<HTMLTextAreaElement> &
  React.RefObject<HTMLTextAreaElement | null> {
  const callback = (el: HTMLTextAreaElement | null) => {
    const previous = textareaRef.current;
    if (previous === el) return;
    if (previous) {
      discardMirror(previous);
      hosts.current.delete(previous);
    }
    textareaRef.current = el;
  };
  // Expose the live node for imperative focus/blur/selection consumers.
  // 命令的に focus/blur/選択範囲を操作する利用側のために、現在のノードを current として公開する。
  // 【補足】React の ref はコールバック関数か { current } オブジェクトのどちらかだが、ここでは
  // 関数に current の getter を生やして両方として使えるようにしている。
  return Object.defineProperty(callback, 'current', {
    get: () => textareaRef.current,
  }) as typeof callback & React.RefObject<HTMLTextAreaElement | null>;
}

// 【補足】useComposerCore() の戻り値。ChatEditor.tsx はこれを使って CodeMirror のコンテナ、
// モバイル textarea、添付プレビュー、スラッシュ/@ メニュー、履歴検索 UI などを描画する。
export interface UseComposerCoreReturn {
  containerRef: React.RefObject<HTMLDivElement | null>;
  viewRef: React.RefObject<EditorView | null>;
  workspaceActionsRef: React.RefObject<AtMentionWorkspaceActions | undefined>;
  mobileComposer: MobileComposerBackend | null;
  focus: () => void;
  submitText: () => void;
  clearText: () => void;
  getText: () => string;
  hasInput: () => boolean;
  hasAttachments: boolean;
  hasContent: boolean;
  canSubmit: boolean;
  /**
   * The content-independent submit guards (disabled, submitDisabled, draft
   * restore, pending attachment batches, workspace upload). `canSubmit` is
   * `!submitBlocked && hasContent`; render sites that relax the content term
   * must keep these guards.
   *
   * 日本語
   * 内容に依存しない送信ガード（disabled、submitDisabled、下書き復元中、保留中の添付バッチ、
   * ワークスペースへのアップロード）。`canSubmit` は `!submitBlocked && hasContent`。
   * 内容の条件を緩める描画箇所でも、これらのガードは維持しなければならない。
   */
  submitBlocked: boolean;
  /** True while `prepareSubmit` is running ahead of a user-initiated submit. （ユーザー操作の送信に先立ち `prepareSubmit` を実行している間 true） */
  submitPreparing: boolean;
  pendingImageBatchCount: number;
  imageDragActive: boolean;
  clearImageDragState: () => void;
  ingestFiles: (files: readonly File[]) => boolean;
  imageTransferHandlers: ComposerImageTransferHandlers;
  handle: EditorHandle;
  pastedImages: PromptImage[];
  removeImage: (index: number) => void;
  pastedFiles: PromptFile[];
  removeFile: (index: number) => void;
  expandPastedText: (index: number) => void;
  composerTags: WebShellComposerTag[];
  removeTopTag: (id: string) => void;
  addTags: (
    tags: readonly WebShellComposerTag[],
    options?: WebShellComposerTagOptions,
  ) => void;
  removeInlineTags: (predicate?: (tag: WebShellComposerTag) => boolean) => void;
  insertText: (text: string, options?: WebShellComposerTextOptions) => void;
  pressEditingKey: (key: 'up' | 'down' | 'right' | 'slash') => void;
  resetVerticalColumn: () => void;
  setComposing: (active: boolean) => void;
  setText: (text: string) => void;
  submit: (input?: WebShellComposerInput) => void;
  clear: (options?: { text?: boolean; tags?: boolean }) => void;
  retryLast: () => void;
  replaceEditorText: (text: string) => void;
  shellMode: boolean;
  setShellMode: React.Dispatch<React.SetStateAction<boolean>>;
  toggleShellMode: () => void;
  currentMode: string;
  sessionName: string | undefined;
  searchState: SearchState;
  showShortcutHints: boolean;
  followupState: UseDaemonFollowupSuggestionReturn['followupState'];
  disabled: boolean;
  onAcceptFollowup: UseDaemonFollowupSuggestionReturn['onAcceptFollowup'];
  onDismissFollowup: UseDaemonFollowupSuggestionReturn['onDismissFollowup'];
  slashMenu: SlashMenuState | null;
  openSlashMenu: () => boolean;
  closeSlashMenu: () => void;
  selectSlashCompletion: (index: number) => boolean;
  acceptSlashCompletion: (index?: number, submit?: boolean) => boolean;
  atMenu: AtMentionMenuState | null;
  closeAtMenu: () => void;
  selectAtCompletion: (index: number) => boolean;
  acceptAtCompletion: (index?: number) => boolean;
  enterAtCategory: (index?: number) => boolean;
  backAtCategories: () => false | 'items' | 'categories';
  updateAtSearch: (query: string) => boolean;
  selectAtTab: (tabId: string) => boolean;
}

// 【補足】コンポーザーの本体フック。大まかな構成:
// 1. オプションの分割代入と、最新値を参照するための各種 ref（xxxRef.current = xxx）の用意。
//    【補足】コールバックや CodeMirror の拡張は一度しか作らないため、古い props を掴まないよう ref 経由で読む。
// 2. 下書き（localStorage + 共有下書きセッション）の読み込み・保存・セッション間移行。
// 3. 入力履歴（ローカル/ワークスペース）、履歴検索、矢印キー操作。
// 4. 画像・ファイル添付の取り込みレーン、大きな貼り付けの折りたたみ。
// 5. CodeMirror EditorView の生成（デスクトップ）またはモバイル textarea バックエンド。
// 6. スラッシュメニュー・@ メニュー・フォローアップ提案の制御、送信処理（submitText）。
export function useComposerCore(
  options: UseComposerCoreOptions,
): UseComposerCoreReturn {
  const {
    onSubmit,
    prepareSubmit,
    onInputTextChange,
    onCycleMode,
    cycleModeOnTab = false,
    onToggleShortcuts,
    disabled = false,
    submitDisabled = false,
    fileDragEnabled = true,
    placeholderText = 'Type a message...',
    commands,
    skills = [],
    allowEmptySlashMenu = false,
    slashArgumentCompleter,
    slashCommandCategoryOrder,
    autoSubmitSlashCommands = false,
    queuedMessages = [],
    onPopQueuedMessages,
    currentMode = 'default',
    onFocusFooter,
    dialogOpen = false,
    followupState,
    onAcceptFollowup,
    onDismissFollowup,
    sessionId,
    sessionName,
    composerInput,
    composerInputVersion,
    builtinAtProviders,
    atProviders,
    atWorkspaceCwd,
    composerScopeKey,
    disableLegacyHistoryFallback = false,
    shellModeEnabled = true,
    attachmentsEnabled = true,
    workspaceFeaturesEnabled = true,
    fileReferenceActions,
    persistFileReferences = false,
    composerTagIcons,
    parseUserMessageContent,
    renderComposerTag,
    renderComposerTagTooltip,
    onComposerTagClick,
    onFileTagClick,
    onImageIngestionNotice,
    onFileUploadRequest,
    workspaceUploadBusy = false,
    editorTheme,
  } = options;

  const persistFileReferencesRef = useRef(persistFileReferences);
  persistFileReferencesRef.current = persistFileReferences;
  const workspace = useOptionalComposerWorkspace();
  const { language, t } = useI18n();
  const arrowKeyHistoryEnabled =
    useContext(ArrowKeyHistoryContext)?.enabled ?? true;
  const arrowKeyHistoryEnabledRef = useRef(arrowKeyHistoryEnabled);
  arrowKeyHistoryEnabledRef.current = arrowKeyHistoryEnabled;
  const portalRoot = useWebShellPortalRoot();
  const storageScopeKey = composerScopeKey ?? atWorkspaceCwd;
  const storageScopeRef = useRef(storageScopeKey);
  storageScopeRef.current = storageScopeKey;
  const defaultPrimaryScopeRef = useRef(
    atWorkspaceCwd === undefined && composerScopeKey === undefined,
  );
  defaultPrimaryScopeRef.current =
    atWorkspaceCwd === undefined && composerScopeKey === undefined;
  const promptHistoryStorageKey = getPromptHistoryStorageKey(storageScopeKey);
  const legacyPromptHistoryStorageKey = getPromptHistoryStorageKey();
  const promptHistoryFallbackStorageKey =
    disableLegacyHistoryFallback ||
    promptHistoryStorageKey === legacyPromptHistoryStorageKey
      ? undefined
      : legacyPromptHistoryStorageKey;
  const shellHistoryStorageKey = getShellHistoryStorageKey(storageScopeKey);
  const legacyShellHistoryStorageKey = getShellHistoryStorageKey();
  const shellHistoryFallbackStorageKey =
    disableLegacyHistoryFallback ||
    shellHistoryStorageKey === legacyShellHistoryStorageKey
      ? undefined
      : legacyShellHistoryStorageKey;
  const composerDraftStorageKey = getComposerDraftStorageKey(
    sessionId,
    storageScopeKey,
  );
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  // Mobile textarea backend (#5958). When active, no EditorView is ever
  // created: ChatEditor renders a plain controlled <textarea> instead, and
  // the imperative methods below branch on `isTouchComposer`. The draft is
  // mirrored into a ref so submit/getText read synchronously.
  // モバイル用 textarea バックエンド（#5958）。有効な場合 EditorView は一切作らず、ChatEditor は
  // 素の制御された <textarea> を描画し、以下の命令的メソッドは `isTouchComposer` で分岐する。
  // 下書きは ref にも複製しているので、submit/getText は同期的に読める。
  // 【補足】React の state は次の描画まで更新が見えないため、即時に読みたい値は ref にも持つ。
  const isTouchComposer = useIsTouchComposer();
  const mobileTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const expandedTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [mobileText, setMobileTextState] = useState(() =>
    isTouchComposer
      ? (loadComposerDraftData(composerDraftStorageKey, persistFileReferences)
          ?.text ?? '')
      : '',
  );
  const mobileTextRef = useRef(mobileText);
  const mobileTextVersionRef = useRef(0);
  const mobileSelectionRef = useRef<[number, number]>([
    mobileText.length,
    mobileText.length,
  ]);
  const pendingMobileCaretRef = useRef<number | null>(null);
  const composingRef = useRef(false);
  const restoredInputAnnotationsRef = useRef<DaemonInputAnnotation[]>([]);
  const skipNextRestoredAnnotationMappingRef = useRef(false);
  const draftIdentityRef = useRef({
    sessionId,
    workspaceCwd: storageScopeKey,
    storageKey: composerDraftStorageKey,
  });
  const draftSessionAssignmentRef = useRef<ComposerDraftAssignment | undefined>(
    undefined,
  );
  const unscopedDraftEditedRef = useRef(false);
  const saveCurrentDraftRef = useRef<() => void>(() => undefined);
  const scheduleDraftSaveRef = useRef<() => void>(() => undefined);
  const applyingSharedDraftRef = useRef(false);
  const publishDraftContentRef = useRef<() => void>(() => undefined);
  const publishDraftIngestionRef = useRef<() => void>(() => undefined);
  // 【補足】入力履歴をデーモンのワークスペースに保存・読み込みする場合の対象を決める。
  // ワークスペース機能 'workspace_input_history' が無い、対象ワークスペースが一意に決まらない、
  // 信頼されていない（trusted === false）などの場合は undefined にしてローカル履歴のみを使う。
  // プライマリワークスペースは targetKey '<primary>'、それ以外は 'workspace:<id>' で識別する。
  const inputHistoryTarget = useMemo(() => {
    if (!workspace || !workspaceFeaturesEnabled) return undefined;
    const features = workspace.capabilities?.features ?? [];
    if (!features.includes('workspace_input_history')) return undefined;
    if (typeof workspace.actions?.loadInputHistory !== 'function')
      return undefined;
    const listed = workspace.capabilities?.workspaces ?? [];
    if (atWorkspaceCwd) {
      if (listed.length === 0) {
        if (workspace.workspaceCwd && atWorkspaceCwd !== workspace.workspaceCwd)
          return undefined;
        return {
          workspaceId: undefined as string | undefined,
          targetKey: '<primary>',
          workspaceCwd: workspace.workspaceCwd ?? atWorkspaceCwd,
        };
      }
      const matches = listed.filter((entry) => entry.cwd === atWorkspaceCwd);
      if (matches.length !== 1) return undefined;
      if (matches[0].primary) {
        return {
          workspaceId: undefined as string | undefined,
          targetKey: '<primary>',
          workspaceCwd: matches[0].cwd,
        };
      }
      if (
        matches[0].trusted === false ||
        !features.includes('workspace_qualified_rest_core')
      ) {
        return undefined;
      }
      return {
        workspaceId: matches[0].id as string | undefined,
        targetKey: `workspace:${matches[0].id}`,
        workspaceCwd: matches[0].cwd,
      };
    }
    if (listed.length === 0) {
      return {
        workspaceId: undefined as string | undefined,
        targetKey: '<primary>',
        workspaceCwd: workspace.workspaceCwd,
      };
    }
    const primaryMatches = listed.filter((entry) => entry.primary);
    if (primaryMatches.length !== 1) return undefined;
    return {
      workspaceId: undefined as string | undefined,
      targetKey: '<primary>',
      workspaceCwd: primaryMatches[0].cwd,
    };
  }, [workspace, workspaceFeaturesEnabled, atWorkspaceCwd]);

  const composerIdentityRef = useRef({
    sessionId,
    promptHistoryStorageKey,
    promptHistoryFallbackStorageKey,
    draftStorageKey: composerDraftStorageKey,
    inputHistoryTargetKey: inputHistoryTarget?.targetKey,
  });
  composerIdentityRef.current = {
    sessionId,
    promptHistoryStorageKey,
    promptHistoryFallbackStorageKey,
    draftStorageKey: composerDraftStorageKey,
    inputHistoryTargetKey: inputHistoryTarget?.targetKey,
  };
  const tooltipPortalRef = useRef<HTMLDivElement | null>(null);
  const onSubmitRef = useRef(onSubmit);
  onSubmitRef.current = onSubmit;
  const onInputTextChangeRef = useRef(onInputTextChange);
  onInputTextChangeRef.current = onInputTextChange;
  // Mirrors the CodeMirror updateListener contract: every draft change —
  // typing or programmatic (setText, clear, history restore, post-submit
  // clear) — notifies onInputTextChange, so parent trackers never go stale.
  // Native textareas hold the desired column for a whole vertical run; keep it
  // across consecutive up/down presses until a horizontal move, edit or
  // selection jump resets it.
  //
  // 日本語
  // CodeMirror の updateListener と同じ契約に合わせる: 入力でもプログラムからの変更（setText、clear、
  // 履歴の復元、送信後のクリア）でも、下書きの変更はすべて onInputTextChange に通知するので、
  // 親側の追跡が古くならない。
  // ネイティブの textarea は縦移動が続く間、目標の列を保持する。横移動・編集・選択範囲のジャンプで
  // リセットされるまで、連続した上下キー押下の間この列を保つ。
  const verticalColumnRef = useRef<number | null>(null);
  // The displayed line the last vertical move actually landed on. At a
  // wrap boundary the next press must use this line, not the line of the
  // character after the caret — otherwise Up re-selects the same offset.
  // 直前の縦移動で実際に着地した表示行。折り返し境界では、キャレット直後の文字の行ではなく
  // この行を使って次の押下を処理する必要がある。そうしないと↑で同じ位置が再選択されてしまう。
  const verticalLineStartRef = useRef<number | null>(null);
  // Cache the layout that packed the anchor: reflow can change visual lines
  // without a selection event, so an offset alone is not a stable identity.
  // アンカーを配置したレイアウトをキャッシュする。リフロー（再レイアウト）は選択イベント無しに
  // 表示行を変え得るので、オフセットだけでは安定した識別子にならない。
  const verticalLayoutKeyRef = useRef<string | null>(null);
  const mirrorHostsRef = useRef<Set<HTMLTextAreaElement>>(new Set());
  const mobileTextareaCallbackRef = useMemo(
    () => createComposerMirrorRef(mobileTextareaRef, mirrorHostsRef),
    [],
  );
  const expandedTextareaCallbackRef = useMemo(
    () => createComposerMirrorRef(expandedTextareaRef, mirrorHostsRef),
    [],
  );
  // selectionchange (React onSelect) also fires for our own setSelectionRange
  // calls; without this exemption the reset would erase the column we just
  // remembered and the vertical run would crawl like the pre-fix behavior.
  // selectionchange（React の onSelect）は自分で呼んだ setSelectionRange でも発火する。この例外扱いが
  // 無いと、覚えたばかりの列がリセットで消え、縦移動が修正前のようにじわじわ進む挙動になる。
  const programmaticSelectionRef = useRef<[number, number] | null>(null);
  // 【補足】モバイル textarea の本文を更新する唯一の入口。編集回数の記録、入力注釈の位置追従、
  // 縦移動状態のリセット、下書き保存のスケジュール、親への通知、共有下書きへの公開をまとめて行う。
  const setMobileText = useCallback((text: string) => {
    if (!applyingSharedDraftRef.current && mobileTextRef.current !== text) {
      markComposerDraftEdited(draftIdentityRef.current.storageKey);
    }
    restoredInputAnnotationsRef.current =
      mapRestoredInputAnnotationsAfterTextChange(
        restoredInputAnnotationsRef.current,
        mobileTextRef.current,
        text,
      );
    mobileTextVersionRef.current += 1;
    mobileTextRef.current = text;
    verticalColumnRef.current = null;
    verticalLineStartRef.current = null;
    verticalLayoutKeyRef.current = null;
    programmaticSelectionRef.current = null;
    if (text === '') {
      for (const host of mirrorHostsRef.current) discardMirror(host);
    }
    setMobileTextState(text);
    if (draftIdentityRef.current.storageKey === undefined) {
      unscopedDraftEditedRef.current = true;
    }
    if (
      !applyingSharedDraftRef.current &&
      !historyBrowseActiveRef.current &&
      !searchModeRef.current
    ) {
      scheduleDraftSaveRef.current();
    }
    onInputTextChangeRef.current?.(text);
    publishDraftContentRef.current();
  }, []);
  useEffect(() => {
    if (isTouchComposer && mobileTextRef.current) {
      onInputTextChangeRef.current?.(mobileTextRef.current);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const hosts = mirrorHostsRef.current;
    return () => {
      for (const host of hosts) discardMirror(host);
      hosts.clear();
    };
  }, []);
  // 【補足】以下は「最新の props を ref に写す」定型パターン。CodeMirror のキーマップや
  // useCallback([]) で一度だけ作った関数から、常に最新のコールバック・設定値を読むために使う。
  const onCycleModeRef = useRef(onCycleMode);
  onCycleModeRef.current = onCycleMode;
  const cycleModeOnTabRef = useRef(cycleModeOnTab);
  cycleModeOnTabRef.current = cycleModeOnTab;
  const onToggleShortcutsRef = useRef(onToggleShortcuts);
  onToggleShortcutsRef.current = onToggleShortcuts;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const submitDisabledRef = useRef(submitDisabled);
  submitDisabledRef.current = submitDisabled;
  const fileDragEnabledRef = useRef(fileDragEnabled);
  fileDragEnabledRef.current = fileDragEnabled;
  const attachmentsEnabledRef = useRef(attachmentsEnabled);
  attachmentsEnabledRef.current = attachmentsEnabled;
  const workspaceUploadBusyRef = useRef(workspaceUploadBusy);
  workspaceUploadBusyRef.current = workspaceUploadBusy;
  const commandsRef = useRef(commands);
  commandsRef.current = commands;
  const allowEmptySlashMenuRef = useRef(allowEmptySlashMenu);
  allowEmptySlashMenuRef.current = allowEmptySlashMenu;
  const slashArgumentCompleterRef = useRef(slashArgumentCompleter);
  slashArgumentCompleterRef.current = slashArgumentCompleter;
  const skillsRef = useRef(skills);
  skillsRef.current = skills;
  const slashCommandCategoryOrderRef = useRef(slashCommandCategoryOrder);
  slashCommandCategoryOrderRef.current = slashCommandCategoryOrder;
  const tRef = useRef(t);
  tRef.current = t;
  const queuedMessagesRef = useRef(queuedMessages);
  queuedMessagesRef.current = queuedMessages;
  const onPopQueuedMessagesRef = useRef(onPopQueuedMessages);
  onPopQueuedMessagesRef.current = onPopQueuedMessages;
  const followupStateRef = useRef(followupState);
  followupStateRef.current = followupState;
  const onAcceptFollowupRef = useRef(onAcceptFollowup);
  onAcceptFollowupRef.current = onAcceptFollowup;
  const onDismissFollowupRef = useRef(onDismissFollowup);
  onDismissFollowupRef.current = onDismissFollowup;
  const onImageIngestionNoticeRef = useRef(onImageIngestionNotice);
  onImageIngestionNoticeRef.current = onImageIngestionNotice;
  const onFocusFooterRef = useRef(onFocusFooter);
  onFocusFooterRef.current = onFocusFooter;
  const languageRef = useRef(language);
  languageRef.current = language;
  const workspaceActionsRef = useRef<AtMentionWorkspaceActions | undefined>(
    undefined,
  );
  // 【補足】@ メンションのファイル検索に使うワークスペース操作を決める。優先順位:
  // 1. 呼び出し側が明示した fileReferenceActions
  // 2. ワークスペース機能が無効なら undefined（ファイル候補を出さない）
  // 3. atWorkspaceCwd 指定時は、その cwd のワークスペースクライアントで glob / dirList を行う
  //    （AbortSignal で中断されたら空結果を返す）
  // 4. それ以外はコンテキストの既定アクション
  if (fileReferenceActions) {
    workspaceActionsRef.current = fileReferenceActions;
  } else if (!workspaceFeaturesEnabled) {
    workspaceActionsRef.current = undefined;
  } else if (workspace && atWorkspaceCwd) {
    const client = workspace.client.workspaceByCwd(atWorkspaceCwd);
    workspaceActionsRef.current = {
      ...workspace.actions,
      async globWorkspace(pattern, options) {
        options?.signal?.throwIfAborted();
        const result = (await client.glob(pattern, {
          maxResults: options?.maxResults,
          signal: options?.signal,
        })) as { matches?: unknown[] };
        options?.signal?.throwIfAborted();
        const matches = Array.isArray(result.matches)
          ? result.matches.filter(
              (match): match is string => typeof match === 'string',
            )
          : [];
        return { matches };
      },
      async listDirectory(dirPath, options) {
        if (options?.signal?.aborted) {
          return { kind: 'list', path: dirPath, entries: [], truncated: false };
        }
        const result = (await client.dirList(dirPath)) as {
          kind: 'list';
          path: string;
          entries: Array<{
            name: string;
            kind: 'file' | 'directory' | 'symlink' | 'other';
            ignored: boolean;
          }>;
          truncated: boolean;
        };
        if (options?.signal?.aborted) {
          return { kind: 'list', path: dirPath, entries: [], truncated: false };
        }
        return result;
      },
    };
  } else {
    workspaceActionsRef.current = workspace?.actions;
  }
  const composerTagIconsRef = useRef(composerTagIcons);
  composerTagIconsRef.current = composerTagIcons;
  const parseUserMessageContentRef = useRef(parseUserMessageContent);
  parseUserMessageContentRef.current = parseUserMessageContent;
  const renderComposerTagRef = useRef(renderComposerTag);
  renderComposerTagRef.current = renderComposerTag;
  const renderComposerTagTooltipRef = useRef(renderComposerTagTooltip);
  renderComposerTagTooltipRef.current = renderComposerTagTooltip;
  const onComposerTagClickRef = useRef(onComposerTagClick);
  onComposerTagClickRef.current = onComposerTagClick;
  const onFileTagClickRef = useRef(onFileTagClick);
  onFileTagClickRef.current = onFileTagClick;
  // 【補足】公開タグに表示用の情報（アイコン URL、カスタム描画、ツールチップ、クリックハンドラ）を
  // 付け足して InlineComposerTag にする。プレビュー可能なファイルタグは onFileTagClick を優先する。
  // ホスト提供のツールチップ描画が例外を投げても、警告を出してツールチップ無しで続行する。
  const resolveComposerTagIcon = useCallback(
    (tag: WebShellComposerTag): InlineComposerTag => {
      const iconUrl =
        tag.icon ??
        getComposerTagIconUrl(tag.kind, composerTagIconsRef.current);
      const info = {
        tag,
        placement: 'composer' as const,
        readonly: false,
      };
      let tooltip: ReactNode | null | undefined;
      try {
        tooltip = renderComposerTagTooltipRef.current?.(info);
      } catch (error) {
        console.warn('[WebShell] inline tag tooltip render failed', error);
      }
      const tooltipText =
        typeof tooltip === 'string' || typeof tooltip === 'number'
          ? String(tooltip)
          : undefined;
      const onClick =
        tag.kind === 'file'
          ? isPreviewableFileComposerTag(tag)
            ? (onFileTagClickRef.current ?? onComposerTagClickRef.current)
            : onComposerTagClickRef.current
          : onComposerTagClickRef.current;
      return {
        ...tag,
        ...(iconUrl ? { iconUrl } : {}),
        ...(renderComposerTagRef.current
          ? { renderContent: renderComposerTagRef.current }
          : {}),
        ...(tooltip !== undefined && tooltip !== null ? { tooltip } : {}),
        ...(tooltipText ? { tooltipText } : {}),
        ...(onClick ? { onClick } : {}),
      };
    },
    [],
  );
  // 【補足】シェルモード（入力をシェルコマンドとして送るモード【推測】）。shellModeEnabled が false の間は
  // どんな値を設定しようとしても false に固定する。
  const [shellMode, setShellModeState] = useState(false);
  const shellModeEnabledRef = useRef(shellModeEnabled);
  shellModeEnabledRef.current = shellModeEnabled;
  const setShellMode = useCallback<
    React.Dispatch<React.SetStateAction<boolean>>
  >((value) => {
    setShellModeState((previous) =>
      shellModeEnabledRef.current
        ? typeof value === 'function'
          ? value(previous)
          : value
        : false,
    );
  }, []);
  useEffect(() => {
    if (!shellModeEnabled) setShellModeState(false);
  }, [shellModeEnabled]);
  const shellModeRef = useRef(shellMode);
  shellModeRef.current = shellMode;
  // 【補足】@ メンションメニューの状態と操作は ./useAtMentionMenu.ts に分離されている。
  // 候補確定時はインラインタグとして挿入するため、addInlineTagEffect を生成する関数を渡す。
  const atMenu = useAtMentionMenu({
    viewRef,
    disabledRef,
    shellModeRef,
    workspaceActionsRef,
    workspaceKey: fileReferenceActions?.scopeKey ?? atWorkspaceCwd,
    builtinProviders: builtinAtProviders,
    providers: atProviders,
    onUploadRequest: onFileUploadRequest,
    createInlineTagEffect: (range) =>
      addInlineTagEffect.of({
        ...range,
        tag: resolveComposerTagIcon(range.tag),
      }),
  });
  const closeAtMenuState = atMenu.close;
  const refreshAtMenuForView = atMenu.refreshForView;

  // 【補足】タグのアイコン・描画・クリック系の props が変わったら、既存のインラインタグを
  // いったん全消去して同じ位置に再追加し、新しい表示設定でチップを作り直す。
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const effects: StateEffect<unknown>[] = [clearInlineTagsEffect.of()];
    view.state
      .field(inlineComposerTagField)
      .between(0, view.state.doc.length, (from, to, value) => {
        const tag = (value.spec as Partial<InlineTagDecorationSpec>).tag;
        if (!tag) return;
        effects.push(
          addInlineTagEffect.of({
            from,
            to,
            tag: resolveComposerTagIcon(toPublicComposerTag(tag)),
          }),
        );
      });
    if (effects.length === 1) return;
    view.dispatch({ effects });
  }, [
    composerTagIcons,
    onComposerTagClick,
    renderComposerTag,
    renderComposerTagTooltip,
    resolveComposerTagIcon,
  ]);

  const toggleShellMode = useCallback(() => {
    if (!shellModeEnabledRef.current) return;
    if (followupStateRef.current?.isVisible) {
      onDismissFollowupRef.current?.();
    }
    setShellMode((value) => !value);
    viewRef.current?.focus();
  }, [setShellMode]);
  const [searchMode, setSearchMode] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchMatches, setSearchMatches] = useState<string[]>([]);
  const [searchActiveIndex, setSearchActiveIndex] = useState(0);
  const searchModeRef = useRef(searchMode);
  searchModeRef.current = searchMode;
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchUiRef = useRef<HTMLDivElement>(null);
  const searchDraftRef = useRef('');
  const [pastedImages, setPastedImages] = useState<PromptImage[]>([]);
  const pastedImagesRef = useRef<PromptImage[]>([]);
  const [pastedFiles, setPastedFiles] = useState<PromptFile[]>([]);
  const pastedFilesRef = useRef<PromptFile[]>([]);
  // The text draft lives in localStorage; attachments need the roomier origin
  // quota, so they get their own store keyed by the same draft key.
  // テキストの下書きは localStorage に置くが、添付はより大きなオリジン容量が必要なので、
  // 同じ下書きキーで引く専用ストアを使う。
  // 【補足】専用ストアの実装は ./composer-draft-attachments.ts（【推測】IndexedDB ベース）。
  const [draftAttachmentStore] = useState(() =>
    createComposerDraftAttachmentStore(),
  );
  // 【補足】共有下書きセッション（同じ下書きキーを使う複数のコンポーザー間で内容を同期する仕組み）
  // への購読情報。session.subscribe() で変更通知を受け、applySharedDraftRef で自分の表示へ反映する。
  const sharedDraftRef = useRef<{
    session: ComposerDraftSession;
    unsubscribe: () => void;
    listener: (change: ComposerDraftChange) => void;
  } | null>(null);
  const readDraftContentRef = useRef<() => ComposerDraftContent>(() => ({
    text: '',
    inlineTags: [],
    tags: [],
    inputAnnotations: [],
  }));
  const applySharedDraftRef = useRef<
    (
      session: ComposerDraftSession,
      change: ComposerDraftChange,
      moveCursorToEnd?: boolean,
    ) => void
  >(() => undefined);
  const activeDraftAttachmentRestoreRef = useRef<ComposerDraftSession | null>(
    null,
  );
  const draftReferenceFrameRef = useRef<number | undefined>(undefined);
  const cancelDeferredDraftReferences = useCallback(() => {
    if (draftReferenceFrameRef.current === undefined) return;
    window.cancelAnimationFrame(draftReferenceFrameRef.current);
    draftReferenceFrameRef.current = undefined;
  }, []);
  // 【補足】大きな下書き（64KiB 以上）では、カスタムタグの解析を描画後まで遅らせる。その遅延分を
  // ここで解析し、解析待ちの間の編集に合わせて位置を写し替え、既存タグと重ならないものを確定する。
  const restoreDeferredDraftReferences = useCallback(() => {
    const session = sharedDraftRef.current?.session;
    const pending = session?.content.pendingCustomReferences;
    const parser = parseUserMessageContentRef.current;
    if (!session || !pending || !parser || !viewRef.current) return;
    const references = getCustomDraftReferences(pending.draft, parser).flatMap(
      (range) => mapPendingDraftRange(range, pending, session.content.text),
    );
    session.resolveCustomReferences(
      references.filter(
        (range) =>
          !session.content.inlineTags.some(
            (tag) => tag.start < range.end && tag.end > range.start,
          ),
      ),
    );
  }, []);
  const [draftAttachmentsRestoring, setDraftAttachmentsRestoring] =
    useState(false);
  const composerMountedRef = useRef(true);
  const [pendingImageBatchCount, setPendingImageBatchCount] = useState(0);
  const [imageDragActive, setImageDragActive] = useState(false);
  const imageDragDepthRef = useRef(0);
  const imageIngestionLaneRef = useRef<ImageIngestionLane>(
    createImageIngestionLane(0),
  );
  const clearImageDragState = useCallback(() => {
    imageDragDepthRef.current = 0;
    setImageDragActive(false);
  }, []);
  // 【補足】取り込みレーンを新しい世代で作り直し、読み込み中の FileReader を abort して
  // 添付をすべて破棄する。古い世代のバッチは完了しても結果が反映されなくなる。
  const resetImageIngestion = useCallback((updateState = true) => {
    const previousLane = imageIngestionLaneRef.current;
    imageIngestionLaneRef.current = createImageIngestionLane(
      previousLane.generation + 1,
    );
    pastedImagesRef.current = [];
    pastedFilesRef.current = [];
    for (const reader of previousLane.activeReaders) {
      reader.abort();
    }
    previousLane.activeReaders.clear();
    imageDragDepthRef.current = 0;
    if (updateState) {
      setPastedImages([]);
      setPastedFiles([]);
      setPendingImageBatchCount(0);
      setImageDragActive(false);
    }
    publishDraftIngestionRef.current();
  }, []);
  // 【補足】下書きキー key の共有下書きセッションへ接続し、本文・タグ・添付を復元する。
  // 1. キーが変わっていれば前のセッションの購読を解除する。
  // 2. 既存セッションが無ければ localStorage（または切り替え元の下書き switchedDraft）から内容を作る。
  //    カスタムタグは 64KiB 以上なら pendingCustomReferences として後回しにする。
  // 3. セッションを購読し、内容を表示へ反映。後回し分は requestAnimationFrame 2 回後（描画後）に解析する。
  // 4. 添付が有効なら添付ストアから添付を復元する。
  const restoreDraftAttachments = useCallback(
    (
      key: string | undefined,
      switchedDraft?: StoredComposerReferenceDraft,
    ): void => {
      activeDraftAttachmentRestoreRef.current = null;
      setDraftAttachmentsRestoring(false);
      if (sharedDraftRef.current?.session.key !== key) {
        cancelDeferredDraftReferences();
        sharedDraftRef.current?.unsubscribe();
        sharedDraftRef.current = null;
      }
      if (!key) return;
      const existing = findComposerDraftSession(key);
      const content = existing?.content ?? readDraftContentRef.current();
      const parser = parseUserMessageContentRef.current;
      const stored =
        !existing &&
        (switchedDraft ??
          (!viewRef.current && !isTouchComposer
            ? loadComposerDraftData(key)
            : null));
      const restoreCustom =
        stored && parser && canRestoreCustomDraftReferences(stored);
      const deferCustom =
        restoreCustom &&
        stored.text.length >= DEFER_CUSTOM_DRAFT_REFERENCES_LENGTH;
      const session = getComposerDraftSession(
        key,
        stored
          ? {
              ...content,
              text: stored.text,
              tags: persistFileReferencesRef.current ? stored.tags : [],
              inlineTags: [
                ...validDraftReferences(
                  stored,
                  persistFileReferencesRef.current,
                ),
                ...(restoreCustom && !deferCustom
                  ? getCustomDraftReferences(stored, parser)
                  : []),
              ],
              pendingCustomReferences: deferCustom
                ? { draft: stored }
                : undefined,
            }
          : content,
        draftAttachmentStore,
      );
      if (!sharedDraftRef.current) {
        const listener = (change: ComposerDraftChange) =>
          applySharedDraftRef.current(session, change);
        sharedDraftRef.current = {
          session,
          listener,
          unsubscribe: session.subscribe(listener),
        };
        session.setIngestionCount(
          listener,
          imageIngestionLaneRef.current.pendingBatches,
        );
        applySharedDraftRef.current(session, 'content', Boolean(switchedDraft));
        if (!isTouchComposer && session.content.pendingCustomReferences) {
          // Let the browser paint the draft text before running the host parser.
          // ホストのパーサーを実行する前に、ブラウザに下書きテキストを描画させる。
          draftReferenceFrameRef.current = window.requestAnimationFrame(() => {
            draftReferenceFrameRef.current = window.requestAnimationFrame(
              () => {
                draftReferenceFrameRef.current = undefined;
                restoreDeferredDraftReferences();
              },
            );
          });
        }
      }
      if (attachmentsEnabledRef.current) session.restoreAttachments();
      applySharedDraftRef.current(session, 'attachments');
    },
    [
      cancelDeferredDraftReferences,
      draftAttachmentStore,
      isTouchComposer,
      restoreDeferredDraftReferences,
    ],
  );
  // 【補足】添付の永続化: commit は添付ストアへ直接保存/削除（空なら削除）、enqueue は共有セッションが
  // あればそちら経由（セッションが保存を担う）、sync は現在の添付から値を作り、新規追加があれば
  // 編集回数を増やしてから enqueue する。
  const commitDraftAttachments = useCallback(
    (key: string, value: ComposerDraftAttachments | null): void => {
      if (!draftAttachmentStore) return;
      if (
        value === null ||
        (value.images.length === 0 && value.files.length === 0)
      ) {
        void draftAttachmentStore.delete(key);
        return;
      }
      void draftAttachmentStore.save(key, value);
    },
    [draftAttachmentStore],
  );
  const enqueueDraftAttachments = useCallback(
    (key: string, value: ComposerDraftAttachments | null): void => {
      const shared = findComposerDraftSession(key);
      if (shared) {
        shared.setAttachments(value ?? EMPTY_ATTACHMENTS);
      } else {
        commitDraftAttachments(key, value);
      }
    },
    [commitDraftAttachments],
  );
  const syncDraftAttachments = useCallback(
    (key: string | undefined, attachments?: ComposerDraftAttachments): void => {
      if (!key) return;
      const value = attachments ?? {
        images: [...pastedImagesRef.current],
        files: [...pastedFilesRef.current],
      };
      const previous = findComposerDraftSession(key)?.attachments;
      const added = previous
        ? subtractDraftAttachments(value, previous)
        : value;
      if (added.images.length || added.files.length)
        markComposerDraftEdited(key);
      enqueueDraftAttachments(
        key,
        value.images.length === 0 && value.files.length === 0 ? null : value,
      );
    },
    [enqueueDraftAttachments],
  );
  const forgetDraftAttachments = useCallback(
    (key: string | undefined): void => {
      if (!key) return;
      markComposerDraftEdited(key);
      const shared = findComposerDraftSession(key);
      if (shared) shared.setAttachments(EMPTY_ATTACHMENTS, true);
      else commitDraftAttachments(key, null);
      if (activeDraftAttachmentRestoreRef.current?.key === key) {
        activeDraftAttachmentRestoreRef.current = null;
        setDraftAttachmentsRestoring(false);
      }
    },
    [commitDraftAttachments],
  );
  // 【補足】添付取り込みの警告・エラーをホストへ通知する。ハンドラ未指定ならコンソールに出す。
  // ホストのハンドラが例外を投げてもコンポーザーは止めない。
  const emitImageIngestionNotice = useCallback(
    (tone: 'warning' | 'error', message: string) => {
      const handler = onImageIngestionNoticeRef.current;
      if (handler) {
        try {
          handler(tone, message);
        } catch (error) {
          console.error('[WebShell] image ingestion notice failed', error);
        }
      } else if (tone === 'error') {
        console.error(message);
      } else {
        console.warn(message);
      }
    },
    [],
  );
  const previousAttachmentsEnabledRef = useRef({
    enabled: attachmentsEnabled,
    key: composerDraftStorageKey,
    scope: composerScopeKey,
  });
  useEffect(() => {
    const previous = previousAttachmentsEnabledRef.current;
    previousAttachmentsEnabledRef.current = {
      enabled: attachmentsEnabled,
      key: composerDraftStorageKey,
      scope: composerScopeKey,
    };
    const wasEnabled = previous.enabled;
    if (attachmentsEnabled) {
      // Re-enabled after a disabled stretch: the guard below left the archive
      // intact, so resume reading it now.
      // 無効期間の後に再び有効になった場合: 下のガードで保存済み添付は残してあるので、ここで読み込みを再開する。
      if (!wasEnabled && previous.key === composerDraftStorageKey) {
        restoreDraftAttachments(draftIdentityRef.current.storageKey);
      }
      return;
    }
    // The first frame can arrive before the daemon advertises
    // `session_attachments`; deleting here would erase an archive this
    // composer has not read yet, and nothing would ever restore it. Only an
    // actual enabled→disabled flip drops the stored draft.
    // A destination's capability must not clear the departing draft.
    // 最初のフレームは、デーモンが `session_attachments` を通知する前に来ることがある。ここで削除すると
    // このコンポーザーがまだ読んでいない保存済み添付を消してしまい、二度と復元されない。
    // 保存済み下書きを捨てるのは、実際に有効→無効へ切り替わったときだけ。
    // 切り替え先（別の下書きキー/スコープ）の機能有無で、離れていく下書きを消してはならない。
    if (
      !wasEnabled ||
      previous.key !== composerDraftStorageKey ||
      previous.scope !== composerScopeKey
    )
      return;
    const hadAttachments =
      pastedImagesRef.current.length > 0 || pastedFilesRef.current.length > 0;
    resetImageIngestion();
    forgetDraftAttachments(draftIdentityRef.current.storageKey);
    if (hadAttachments) {
      emitImageIngestionNotice('warning', t('composerAdd.file.attachDisabled'));
    }
  }, [
    attachmentsEnabled,
    composerDraftStorageKey,
    composerScopeKey,
    emitImageIngestionNotice,
    forgetDraftAttachments,
    resetImageIngestion,
    restoreDraftAttachments,
    t,
  ]);
  // 【補足】貼り付け/ドロップで抽出したファイル群を取り込みレーンに積む。戻り値 true は
  // 「このイベントはコンポーザーが引き受けた（ブラウザ既定動作を止めてよい）」の意味。
  // 処理の流れ:
  // 1. pendingBatches を増やし（送信をブロック）、lane.tail の Promise チェーンに非同期処理を連結する。
  // 2. 画像→ファイルの順にサイズ上限付きで読み込む。各 await の後でレーンが入れ替わっていないか
  //    （セッション切り替え等でキャンセルされていないか）を確認する。
  // 3. 受理分を添付に追加（ファイル名は無害化と重複回避）し、下書きへ同期する。
  // 4. 拒否理由ごとに件数を数えて警告・エラーを通知する。
  // 5. 最後に pendingBatches を減らす（catch の後の then なので成功・失敗どちらでも実行される）。
  const enqueueExtractedTransfer = useCallback(
    (transfer: ExtractedFileTransfer) => {
      if (!transfer.claimed) return false;
      if (!attachmentsEnabledRef.current) {
        emitImageIngestionNotice(
          'warning',
          tRef.current('composerAdd.file.attachDisabled'),
        );
        return true;
      }
      if (disabledRef.current) return true;

      const lane = imageIngestionLaneRef.current;
      markComposerDraftEdited(draftIdentityRef.current.storageKey);
      lane.pendingBatches += 1;
      setPendingImageBatchCount(lane.pendingBatches);
      publishDraftIngestionRef.current();
      lane.tail = lane.tail
        .then(async () => {
          if (imageIngestionLaneRef.current !== lane) return;
          const readerLifecycle = {
            onReaderCreated: (reader: FileReader) =>
              lane.activeReaders.add(reader),
            onReaderSettled: (reader: FileReader) =>
              lane.activeReaders.delete(reader),
            isCancelled: () => imageIngestionLaneRef.current !== lane,
          };
          const imageResult = await readImageTransfer(
            transfer.imageCandidates,
            {
              ...readerLifecycle,
              maxBytes: MAX_IMAGE_ATTACHMENT_DATA_BYTES,
            },
          );
          if (imageIngestionLaneRef.current !== lane) return;
          const fileResult = await readFileTransfer(transfer.fileCandidates, {
            maxBytes: MAX_FILE_ATTACHMENT_DATA_BYTES,
          });
          if (imageIngestionLaneRef.current !== lane) return;
          if (imageResult.accepted.length > 0) {
            const next = [...pastedImagesRef.current, ...imageResult.accepted];
            pastedImagesRef.current = next;
            setPastedImages(next);
          }
          if (fileResult.accepted.length > 0) {
            const taken = new Set(
              pastedFilesRef.current.map((file) => file.name),
            );
            const named = fileResult.accepted.map((file) => {
              const name = dedupeAttachmentName(
                sanitizeAttachmentName(file.name),
                taken,
              );
              taken.add(name);
              return { ...file, name };
            });
            const next = [...pastedFilesRef.current, ...named];
            pastedFilesRef.current = next;
            setPastedFiles(next);
          }
          if (
            imageResult.accepted.length > 0 ||
            fileResult.accepted.length > 0
          ) {
            syncDraftAttachments(draftIdentityRef.current.storageKey);
          }
          const rejected = [
            ...transfer.rejected,
            ...imageResult.rejected,
            ...fileResult.rejected,
          ];
          const skipped = rejected.filter(
            ({ reason }) => reason !== 'read-failed' && reason !== 'too-large',
          ).length;
          const tooLarge = rejected.filter(
            ({ reason }) => reason === 'too-large',
          ).length;
          const failed = rejected.filter(
            ({ reason }) => reason === 'read-failed',
          ).length;
          if (skipped > 0) {
            emitImageIngestionNotice(
              'warning',
              tRef.current('editor.imagesSkipped', { count: skipped }),
            );
          }
          if (failed > 0) {
            emitImageIngestionNotice(
              'error',
              tRef.current('editor.imagesReadFailed', { count: failed }),
            );
          }
          if (tooLarge > 0) {
            emitImageIngestionNotice(
              'warning',
              tRef.current('editor.imagesTooLarge', { count: tooLarge }),
            );
          }
        })
        .catch(() => {
          if (imageIngestionLaneRef.current === lane) {
            emitImageIngestionNotice(
              'error',
              tRef.current('editor.imagesReadFailed', { count: 1 }),
            );
          }
        })
        .then(() => {
          if (imageIngestionLaneRef.current !== lane) return;
          lane.pendingBatches = Math.max(0, lane.pendingBatches - 1);
          setPendingImageBatchCount(lane.pendingBatches);
          publishDraftIngestionRef.current();
        });
      return true;
    },
    [emitImageIngestionNotice, syncDraftAttachments],
  );
  const enqueueImageTransfer = useCallback(
    (dataTransfer: DataTransfer, source: 'paste' | 'drop') =>
      enqueueExtractedTransfer(extractFileTransfer(dataTransfer, source)),
    [enqueueExtractedTransfer],
  );
  const ingestFiles = useCallback(
    (files: readonly File[]) => enqueueExtractedTransfer(extractFiles(files)),
    [enqueueExtractedTransfer],
  );
  /**
   * Whether a paste landed in the composer's own editor rather than in one of
   * the other text controls that share the composer surface.
   *
   * 日本語
   * 貼り付けが、コンポーザー面を共有する他のテキスト入力ではなく、コンポーザー自身のエディタに
   * 行われたかどうか。
   */
  const pastedInEditor = useCallback((target: EventTarget | null): boolean => {
    if (!(target instanceof Node)) return false;
    if (mobileTextareaRef.current === target) return true;
    return viewRef.current?.dom.contains(target) ?? false;
  }, []);
  /**
   * Folds an oversized paste into an attachment card. Returns whether the
   * caller should stop the browser's own insertion: a short paste stays inline,
   * and a disabled composer, a shell command, or a host with attachments turned
   * off has no card to fold into, so each leaves today's behavior alone.
   *
   * 日本語
   * サイズの大きい貼り付けを添付カードに折りたたむ。呼び出し側がブラウザ自身の挿入を止めるべきかを返す。
   * 短い貼り付けはインラインのまま。無効化されたコンポーザー、シェルコマンド、添付を無効にしたホストでは
   * 折りたたみ先のカードが無いので、いずれも従来どおりの挙動のままにする。
   * 【補足】選択範囲がある場合や、貼り付け後の本文が `!`（シェル）や `/`（スラッシュコマンド）で
   * 始まる場合も折りたたまない。折りたたむと pasted-text のファイル添付として扱われる（../utils/largePaste.ts）。
   */
  const foldPastedTextIntoCard = useCallback(
    (text: string, textarea = mobileTextareaRef.current): boolean => {
      // The exemptions are checked before the measurement: sizing a paste costs a
      // full UTF-8 encode, which a multi-megabyte paste in shell mode should not
      // pay for something that is about to be discarded.
      // 除外条件はサイズ計測の前に判定する。貼り付けのサイズ計測は UTF-8 への全体エンコードを伴うので、
      // シェルモードでの数 MB の貼り付けが、どうせ捨てる処理のためにそのコストを払うべきではない。
      if (
        disabledRef.current ||
        shellModeRef.current ||
        !attachmentsEnabledRef.current
      ) {
        return false;
      }
      const view = viewRef.current;
      if (
        view?.state.selection.ranges.some((range) => !range.empty) ||
        (textarea && textarea.selectionStart !== textarea.selectionEnd)
      ) {
        return false;
      }
      const draft = view?.state.doc.toString() ?? mobileTextRef.current;
      const caret =
        view?.state.selection.main.from ?? textarea?.selectionStart ?? 0;
      if (
        /^[!/]/.test(draft.trimStart()) ||
        /^[!/]/.test(
          (draft.slice(0, caret) + text + draft.slice(caret)).trimStart(),
        )
      ) {
        return false;
      }
      if (!shouldFoldPastedText(text)) return false;
      const taken = new Set(pastedFilesRef.current.map((file) => file.name));
      const next = [
        ...pastedFilesRef.current,
        createPastedTextFile(text, taken),
      ];
      pastedFilesRef.current = next;
      setPastedFiles(next);
      syncDraftAttachments(draftIdentityRef.current.storageKey);
      return true;
    },
    [syncDraftAttachments],
  );
  // 【補足】コンポーザー面に付けるキャプチャフェーズのイベントハンドラ群（貼り付け・ドラッグ・ドロップ）。
  // 貼り付けの判定順:
  // 1. テキストが URL 1 つだけで、クリップボードに画像 1 枚も含まれる（画像をコピーした場合）→ 画像として添付。
  // 2. エディタへの大きな貼り付け → 添付カードに折りたたむ。
  // 3. テキストが無い（画像・ファイルのみ）→ 取り込みレーンへ。
  // ドラッグは enter/leave の入れ子回数（imageDragDepthRef）でハイライト表示を管理する。
  const imageTransferHandlers = useMemo<ComposerImageTransferHandlers>(
    () => ({
      onPasteCapture: (event) => {
        const pastedText = event.clipboardData.getData('text/plain');
        if (pastedText) {
          const isEditorPaste =
            pastedInEditor(event.target) ||
            (event.target === event.currentTarget &&
              event.currentTarget instanceof HTMLTextAreaElement);
          if (
            isEditorPaste &&
            !disabledRef.current &&
            !shellModeRef.current &&
            attachmentsEnabledRef.current &&
            /^https?:\/\/\S+$/iu.test(pastedText.trim())
          ) {
            const draft =
              viewRef.current?.state.doc.toString() ?? mobileTextRef.current;
            if (/^[!/]/.test(draft.trimStart())) return;
            const transfer = extractFileTransfer(event.clipboardData, 'paste');
            // A copied image can carry its source URL alongside the bitmap.
            // コピーされた画像は、ビットマップと一緒に元の URL をテキストとして持っていることがある。
            if (
              transfer.imageCandidates.length === 1 &&
              transfer.fileCandidates.length === 0 &&
              transfer.rejected.length === 0 &&
              enqueueExtractedTransfer(transfer)
            ) {
              event.preventDefault();
              event.stopPropagation();
              return;
            }
          }
          // These handlers live on the composer surface, which also contains
          // controls that take text of their own (the history search box), so
          // only a paste aimed at the editor may be folded.
          // これらのハンドラはコンポーザー面にあり、そこには独自にテキストを受け取る入力（履歴検索ボックス）
          // も含まれる。そのため折りたたんでよいのはエディタに向けた貼り付けだけ。
          if (
            isEditorPaste &&
            foldPastedTextIntoCard(
              pastedText,
              event.target instanceof HTMLTextAreaElement
                ? event.target
                : undefined,
            )
          ) {
            event.preventDefault();
            event.stopPropagation();
          }
          return;
        }
        if (enqueueImageTransfer(event.clipboardData, 'paste')) {
          event.preventDefault();
          event.stopPropagation();
        }
      },
      onDragEnterCapture: (event) => {
        if (
          !fileDragEnabledRef.current ||
          !hasFileTransferPayload(event.dataTransfer)
        )
          return;
        event.preventDefault();
        imageDragDepthRef.current += 1;
        if (!disabledRef.current) setImageDragActive(true);
      },
      onDragOverCapture: (event) => {
        if (
          !fileDragEnabledRef.current ||
          !hasFileTransferPayload(event.dataTransfer)
        )
          return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
      },
      onDragLeaveCapture: (event) => {
        if (
          !fileDragEnabledRef.current ||
          !hasFileTransferPayload(event.dataTransfer)
        )
          return;
        imageDragDepthRef.current = Math.max(0, imageDragDepthRef.current - 1);
        const nextTarget = event.relatedTarget;
        if (
          !(nextTarget instanceof Node) ||
          !event.currentTarget.contains(nextTarget)
        ) {
          clearImageDragState();
        }
      },
      onDropCapture: (event) => {
        if (!hasFileTransferPayload(event.dataTransfer)) return;
        if (!fileDragEnabledRef.current) {
          // File drags are inert, but still cancel the drop so the browser
          // cannot navigate to the file. Capture-phase preventDefault does
          // not stop propagation, so a host handler can still react.
          // ファイルのドラッグは無効だが、ブラウザがそのファイルへ遷移しないようドロップ自体は取り消す。
          // キャプチャフェーズの preventDefault は伝播を止めないので、ホスト側のハンドラは引き続き反応できる。
          event.preventDefault();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        clearImageDragState();
        if (disabledRef.current) return;
        enqueueImageTransfer(event.dataTransfer, 'drop');
        if (isTouchComposer) {
          mobileTextareaRef.current?.focus();
        } else {
          viewRef.current?.focus();
        }
      },
    }),
    [
      clearImageDragState,
      enqueueExtractedTransfer,
      enqueueImageTransfer,
      foldPastedTextIntoCard,
      isTouchComposer,
      pastedInEditor,
    ],
  );
  useEffect(() => {
    if (!imageDragActive) return;
    window.addEventListener('dragend', clearImageDragState);
    window.addEventListener('blur', clearImageDragState);
    return () => {
      window.removeEventListener('dragend', clearImageDragState);
      window.removeEventListener('blur', clearImageDragState);
    };
  }, [clearImageDragState, imageDragActive]);
  useEffect(() => {
    if (disabled) clearImageDragState();
  }, [clearImageDragState, disabled]);
  useEffect(() => {
    // Disabling attachment drags mid-drag gates the
    // leave handler, so a depth already counted would never drain; clear
    // the highlight explicitly instead of waiting for dragend/blur.
    // ドラッグ途中で添付ドラッグを無効にすると leave ハンドラが働かなくなり、数え済みの深さが
    // 減らなくなる。dragend/blur を待たずにハイライトを明示的に消す。
    if (fileDragEnabled === false) clearImageDragState();
  }, [clearImageDragState, fileDragEnabled]);
  // 【補足】アンマウント時のクリーンアップ: 現在の下書きを即時保存し、共有下書きの購読を解除し、
  // 取り込み中の添付処理を中断する（state 更新はしない: アンマウント後の setState を避ける）。
  useEffect(() => {
    composerMountedRef.current = true;
    return () => {
      composerMountedRef.current = false;
      saveCurrentDraftRef.current();
      sharedDraftRef.current?.unsubscribe();
      sharedDraftRef.current = null;
      activeDraftAttachmentRestoreRef.current = null;
      resetImageIngestion(false);
    };
  }, [resetImageIngestion]);
  const [composerTags, setComposerTagsState] = useState<WebShellComposerTag[]>(
    () =>
      persistFileReferences
        ? (loadComposerDraftData(composerDraftStorageKey, isTouchComposer)
            ?.tags ?? [])
        : [],
  );
  const composerTagsRef = useRef<WebShellComposerTag[]>([]);
  composerTagsRef.current = composerTags;
  const setComposerTags = useCallback<typeof setComposerTagsState>((update) => {
    markComposerDraftEdited(draftIdentityRef.current.storageKey);
    const next =
      typeof update === 'function' ? update(composerTagsRef.current) : update;
    composerTagsRef.current = next;
    setComposerTagsState(next);
    publishDraftContentRef.current();
  }, []);
  // 【補足】下書き保存用のタグ参照情報を作る。file 参照の永続化が有効なら file のインライン/上部タグ、
  // カスタムパーサーがあればカスタムタグの範囲（customInlineRanges）を含める。どちらも無ければ undefined。
  function referenceDraft(
    view: EditorView | null,
  ): Omit<StoredComposerReferenceDraft, 'text'> | undefined {
    const persistFiles = persistFileReferencesRef.current;
    const persistCustom = view && parseUserMessageContentRef.current;
    if (!persistFiles && !persistCustom) return undefined;
    const inlineTags = view ? getInlineComposerTagPlacements(view) : [];
    const pending =
      sharedDraftRef.current?.session.content.pendingCustomReferences;
    const pendingText = pending?.changes
      ? (view?.state.doc.toString() ?? '')
      : '';
    return {
      inlineTags: persistFiles
        ? inlineTags.filter(({ tag }) => tag.kind === 'file')
        : [],
      tags: persistFiles
        ? composerTagsRef.current.filter((tag) => tag.kind === 'file')
        : [],
      customInlineRanges:
        persistCustom && (!pending || pending.draft.customInlineRanges)
          ? [
              ...inlineTags
                .filter(({ tag }) => tag.kind !== 'file')
                .map(({ start, end }) => ({ start, end })),
              ...(pending?.draft.customInlineRanges?.flatMap((range) =>
                mapPendingDraftRange(range, pending, pendingText),
              ) ?? []),
            ]
          : undefined,
    };
  }
  const referenceEffects = useCallback(
    (draft: ComposerReferenceDraft | null) => {
      return (
        draft
          ? validDraftReferences(
              draft,
              persistFileReferencesRef.current,
              Boolean(parseUserMessageContentRef.current),
            )
          : []
      ).map(({ start, end, tag }) =>
        addInlineTagEffect.of({
          from: start,
          to: end,
          tag: resolveComposerTagIcon(tag),
        }),
      );
    },
    [resolveComposerTagIcon],
  );
  const [hasInlineTags, setHasInlineTags] = useState(false);
  const hasInlineTagsRef = useRef(false);
  // 【補足】履歴をたどり始める前の上部タグを、prompt/shell の履歴種別ごとに退避しておく。
  // 履歴閲覧をやめて下書きに戻るとき restoreHistoryDraftTags() で元に戻す（null は「退避なし」）。
  const historyDraftComposerTagsRef = useRef<
    Record<DaemonInputHistoryKind, WebShellComposerTag[] | null>
  >({ prompt: null, shell: null });
  const rememberHistoryDraftTags = useCallback(() => {
    const kind = shellModeRef.current ? 'shell' : 'prompt';
    if (historyDraftComposerTagsRef.current[kind] !== null) return;
    historyDraftComposerTagsRef.current[kind] = [...composerTagsRef.current];
  }, []);
  const restoreHistoryDraftTags = useCallback(() => {
    const kind = shellModeRef.current ? 'shell' : 'prompt';
    const tags = historyDraftComposerTagsRef.current[kind];
    if (tags === null) return;
    historyDraftComposerTagsRef.current[kind] = null;
    const restoredTags = [...tags];
    composerTagsRef.current = restoredTags;
    setComposerTags(restoredTags);
  }, [setComposerTags]);
  const clearRestoredComposerTags = useCallback(() => {
    composerTagsRef.current = [];
    setComposerTags([]);
  }, [setComposerTags]);
  const restoreRawHistoryEntry = useCallback(
    (view: EditorView, text: string) => {
      clearRestoredComposerTags();
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
        effects: clearInlineTagsEffect.of(),
        selection: { anchor: text.length },
      });
    },
    [clearRestoredComposerTags],
  );
  // 【補足】プロンプト履歴の 1 件をエディタに復元する。ホストのパーサーで本文を解析し、タグ部分を
  // インラインタグ（チップ）として再構成する。解析できない・タグが無い場合は素のテキストで復元する。
  // シェル履歴は常に素のテキスト（restoreHistoryEntry で分岐）。
  const restorePromptHistoryEntry = useCallback(
    (view: EditorView, text: string) => {
      const parts = parseUserMessageContentSafely(
        text,
        parseUserMessageContentRef.current,
        '[WebShell] failed to parse composer history content',
        { requireSourcePreservation: true },
      );
      const hasTags = parts?.some((part) => part.type === 'tag') ?? false;
      if (!parts || !hasTags) {
        restoreRawHistoryEntry(view, text);
        return;
      }

      const effects: StateEffect<unknown>[] = [clearInlineTagsEffect.of()];
      let restoredText = '';
      for (const part of parts) {
        if (part.type === 'text') {
          restoredText += part.text;
          continue;
        }
        const serialized = getComposerTagSerialized(part.tag);
        const from = restoredText.length;
        restoredText += serialized;
        effects.push(
          addInlineTagEffect.of({
            from,
            to: restoredText.length,
            tag: resolveComposerTagIcon(part.tag),
          }),
        );
      }
      clearRestoredComposerTags();
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: restoredText,
        },
        effects,
        selection: { anchor: restoredText.length },
      });
    },
    [clearRestoredComposerTags, resolveComposerTagIcon, restoreRawHistoryEntry],
  );
  const restoreHistoryEntry = useCallback(
    (view: EditorView, text: string) => {
      if (shellModeRef.current) {
        restoreRawHistoryEntry(view, text);
        return;
      }
      restorePromptHistoryEntry(view, text);
    },
    [restorePromptHistoryEntry, restoreRawHistoryEntry],
  );
  const restoreSelectedHistoryMatch = useCallback(
    (text: string) => {
      const view = viewRef.current;
      restoreDeferredDraftReferences();
      // A panel recall counts as history browsing on both backends, so the
      // debounced draft save and the session/workspace-switch draft
      // migration keep skipping the restored text; the next edit clears the
      // flag and re-arms persistence (handleMobileChange or a programmatic
      // write on touch, the CodeMirror update listener on desktop).
      // パネルからの呼び戻しはどちらのバックエンドでも履歴閲覧とみなす。そのためデバウンスされた下書き保存や、
      // セッション/ワークスペース切り替え時の下書き移行は、復元したテキストを引き続きスキップする。
      // 次の編集でフラグが消えて永続化が再開される（タッチ端末では handleMobileChange かプログラムからの書き込み、
      // デスクトップでは CodeMirror の updateListener）。
      historyBrowseActiveRef.current = true;
      const kind = shellModeRef.current ? 'shell' : 'prompt';
      const history =
        kind === 'shell'
          ? shellHistoryActionsRef.current
          : historyActionsRef.current;
      history.reset();
      historyDraftComposerTagsRef.current[kind] = null;
      if (!view) {
        if (isTouchComposer) {
          // Plain-text restore: inline tag chips are not recreated on the
          // textarea backend.
          // 素のテキストとして復元する。textarea バックエンドではインラインタグのチップは再作成しない。
          setMobileText(text);
        }
        return;
      }
      restoreHistoryEntry(view, text);
    },
    [
      isTouchComposer,
      restoreHistoryEntry,
      restoreDeferredDraftReferences,
      setMobileText,
    ],
  );
  const composerInputRef = useRef(composerInput);
  composerInputRef.current = composerInput;
  const submitTextRef = useRef<
    (
      view: EditorView | null,
      textOverride?: string,
      tagsOverride?: readonly WebShellComposerTag[],
      suppressFollowupCompletion?: boolean,
    ) => boolean
  >(() => true);
  const prepareSubmitRef = useRef(prepareSubmit);
  prepareSubmitRef.current = prepareSubmit;
  const submitPreparingRef = useRef(false);
  const [submitPreparing, setSubmitPreparing] = useState(false);
  // Runs the host's pre-submit finalization once at a time; a second user
  // submit while it is in flight is dropped, not queued.
  // ホストの送信前確定処理を一度に 1 つだけ実行する。実行中に来た 2 回目のユーザー送信はキューに積まず捨てる。
  // 【補足】戻り値 true なら送信を続行してよい。ref（即時）と state（再描画用）の両方でフラグを持つ。
  const prepareForSubmit = useCallback(async (): Promise<boolean> => {
    if (submitPreparingRef.current) return false;
    const prepare = prepareSubmitRef.current;
    if (!prepare) return true;
    submitPreparingRef.current = true;
    setSubmitPreparing(true);
    try {
      await prepare();
    } catch {
      // A failed finalization cancels the submit, like a session switch or
      // unmount would; the fire-and-forget callers must not see a rejection.
      // 確定処理の失敗は、セッション切り替えやアンマウントと同様に送信を取り消す。
      // 結果を待たずに呼ぶ（fire-and-forget）呼び出し側に reject を見せてはならない。
      return false;
    } finally {
      submitPreparingRef.current = false;
      setSubmitPreparing(false);
    }
    return true;
  }, []);
  // The draft read after the await must still belong to the composer the
  // user submitted from: a session switch during finalization swaps the doc.
  // await の後に読む下書きは、ユーザーが送信したときと同じコンポーザーのものでなければならない。
  // 確定処理の最中にセッションが切り替わると文書が入れ替わるため、識別情報を比較して確認する。
  const submitIdentityMatches = useCallback(
    (identity: typeof composerIdentityRef.current) => {
      const current = composerIdentityRef.current;
      return (
        current.sessionId === identity.sessionId &&
        current.draftStorageKey === identity.draftStorageKey &&
        current.promptHistoryStorageKey === identity.promptHistoryStorageKey
      );
    },
    [],
  );
  // The same predicate submitComposerText enforces, exposed so the submit
  // entrances can refuse BEFORE arming the finalizer — a refused submit must
  // not tear down a live capture — and so render sites can relax only the
  // content term of canSubmit without discarding these guards.
  // submitComposerText が課すのと同じ判定条件。送信の入口が確定処理を起動する「前に」拒否できるよう
  // 公開している（拒否される送信が進行中の音声キャプチャ等を壊してはならない）。また描画箇所が
  // canSubmit の内容条件だけを緩め、これらのガードは捨てずに済むようにするためでもある。
  // 【補足】ブロック条件: 無効化中、送信無効、添付復元中、添付取り込み中のバッチあり、アップロード中。
  const submitGuardsBlock = useCallback(
    () =>
      disabledRef.current ||
      submitDisabledRef.current ||
      activeDraftAttachmentRestoreRef.current !== null ||
      (sharedDraftRef.current?.session.pendingBatches ??
        imageIngestionLaneRef.current.pendingBatches) > 0 ||
      workspaceUploadBusyRef.current,
    [],
  );
  const autoTriggerRef = useRef<{ text: string; from: number } | null>(null);
  const [slashMenu, setSlashMenuState] = useState<SlashMenuState | null>(null);
  const slashMenuRef = useRef<SlashMenuState | null>(null);
  const dismissedSlashMenuRef = useRef<EditorState['doc'] | null>(null);
  const dismissedMobileSlashVersionRef = useRef<number | null>(null);

  // True while the user is paging through input history with the arrow keys
  // and has not typed since. Unlike history.isNavigating() (which stays set
  // until submit), this resets the moment the user edits the text, so a
  // recalled slash command like "/theme" keeps the slash menu closed while a
  // freshly typed "/" lets arrows drive the menu. See the ArrowUp/ArrowDown
  // keymap handlers.
  // ユーザーが矢印キーで入力履歴をたどっていて、その後まだ入力していない間 true。
  // history.isNavigating()（送信まで立ったまま）と異なり、テキストを編集した瞬間にリセットされる。
  // そのため呼び戻した "/theme" のようなスラッシュコマンドではスラッシュメニューが閉じたままになり、
  // 新たに "/" を入力した場合は矢印キーでメニューを操作できる。ArrowUp/ArrowDown のキーマップ処理を参照。
  const historyBrowseActiveRef = useRef(false);

  // 【補足】下書きの自動保存（デバウンス）を設定する effect（マウント時に一度だけ）。
  // - scheduleDraftSave: 最後の編集から 2 秒後に保存。タイマーは 1 つだけ使い、期限（deadline）を
  //   延ばすことで、キー入力ごとに clearTimeout/setTimeout し直すコストを避けている。
  // - flushCurrentDraft: 即時保存。タブが非表示になったとき・pagehide・アンマウント時に呼ぶ。
  // - 履歴閲覧中・履歴検索中は、表示中の履歴テキストを下書きとして保存しない。
  useEffect(() => {
    let draftSaveTimer: number | undefined;
    let draftSaveDeadline = 0;
    let draftDirty = false;
    const clearDraftSaveTimer = () => {
      if (draftSaveTimer !== undefined) {
        window.clearTimeout(draftSaveTimer);
        draftSaveTimer = undefined;
      }
    };
    const saveCurrentDraft = (): boolean => {
      if (historyBrowseActiveRef.current || searchModeRef.current) {
        return false;
      }
      const currentView = viewRef.current;
      const text = currentView
        ? currentView.state.doc.toString()
        : mobileTextRef.current;
      saveComposerDraft(
        draftIdentityRef.current.storageKey,
        text,
        referenceDraft(currentView),
      );
      return true;
    };
    const flushCurrentDraft = () => {
      clearDraftSaveTimer();
      draftSaveDeadline = 0;
      if (draftDirty && saveCurrentDraft()) {
        draftDirty = false;
      }
    };
    const flushDraftAfterIdle = () => {
      const remaining = draftSaveDeadline - Date.now();
      if (remaining > 0) {
        draftSaveTimer = window.setTimeout(flushDraftAfterIdle, remaining);
        return;
      }
      draftSaveTimer = undefined;
      flushCurrentDraft();
    };
    const scheduleDraftSave = () => {
      draftDirty = true;
      draftSaveDeadline = Date.now() + COMPOSER_DRAFT_SAVE_DELAY_MS;
      if (draftSaveTimer === undefined) {
        draftSaveTimer = window.setTimeout(
          flushDraftAfterIdle,
          COMPOSER_DRAFT_SAVE_DELAY_MS,
        );
      }
    };
    saveCurrentDraftRef.current = flushCurrentDraft;
    scheduleDraftSaveRef.current = scheduleDraftSave;
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushCurrentDraft();
    };
    const handlePageHide = () => flushCurrentDraft();
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);

    return () => {
      window.removeEventListener('pagehide', handlePageHide);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      flushCurrentDraft();
      saveCurrentDraftRef.current = () => undefined;
      scheduleDraftSaveRef.current = () => undefined;
    };
  }, []);

  useEffect(() => {
    if (persistFileReferences) scheduleDraftSaveRef.current();
  }, [composerTags, persistFileReferences]);

  const setSlashMenu = useCallback((next: SlashMenuState | null) => {
    if (shallowEqualSlashMenu(slashMenuRef.current, next)) return;
    slashMenuRef.current = next;
    setSlashMenuState(next);
  }, []);

  // 【補足】@ メニューを自動で開くためにコンポーザーが挿入したトリガー文字列（例: "@"）が、
  // 末尾にそのまま残っていれば取り除く。ユーザーが続けて入力していれば触らない。
  const clearAutoAtTriggerIfIntact = useCallback(() => {
    const trigger = autoTriggerRef.current;
    const view = viewRef.current;
    if (!trigger || !view) return;
    const doc = view.state.doc;
    const to = trigger.from + trigger.text.length;
    if (
      doc.length === to &&
      doc.sliceString(trigger.from, to) === trigger.text
    ) {
      view.dispatch({
        changes: {
          from: trigger.from,
          to,
          insert: '',
        },
      });
    }
    autoTriggerRef.current = null;
  }, []);

  const closeAtMenu = useCallback(() => {
    clearAutoAtTriggerIfIntact();
    closeAtMenuState();
  }, [clearAutoAtTriggerIfIntact, closeAtMenuState]);

  const getMobileSelection = useCallback(
    (el: HTMLTextAreaElement | null, text: string): [number, number] => {
      if (el && el.value === text) {
        const start = el.selectionStart ?? text.length;
        const end = el.selectionEnd ?? start;
        return [start, end];
      }
      const [start, end] = mobileSelectionRef.current;
      return [
        Math.max(0, Math.min(start, text.length)),
        Math.max(0, Math.min(end, text.length)),
      ];
    },
    [],
  );

  // 【補足】カーソルのある行が "/" で始まっていれば、スラッシュコマンド補完の候補を計算してメニューを開く。
  // 候補の範囲（from/to）は行内の相対位置なので、行頭位置 lineFrom を足して文書内の絶対位置に直す。
  // スラッシュメニューを開くときは @ メニューを閉じる（同時に 2 つ開かない）。
  const refreshSlashMenuForLine = useCallback(
    (
      lineText: string,
      lineFrom: number,
      cursorInLine: number,
      preferredIndex?: number,
    ) => {
      if (disabledRef.current || shellModeRef.current) {
        setSlashMenu(null);
        return;
      }
      // While browsing history, a recalled slash command (e.g. "/theme")
      // should not pop its argument menu — the user is browsing, not composing.
      // Editing the line re-arms it (historyBrowseActiveRef clears on edit).
      // 履歴閲覧中は、呼び戻したスラッシュコマンド（例: "/theme"）の引数メニューを出さない。
      // ユーザーは閲覧しているのであって入力しているわけではない。行を編集すると再び有効になる
      // （historyBrowseActiveRef は編集でクリアされる）。
      if (historyBrowseActiveRef.current) {
        setSlashMenu(null);
        return;
      }
      if (!lineText.startsWith('/')) {
        setSlashMenu(null);
        return;
      }
      const relativeResult = getSlashCommandCompletionResult(
        lineText,
        cursorInLine,
        commandsRef.current,
        skillsRef.current,
        languageRef.current,
        (key) => tRef.current(key),
        slashCommandCategoryOrderRef.current ?? DEFAULT_COMMAND_CATEGORY_ORDER,
        allowEmptySlashMenuRef.current,
        slashArgumentCompleterRef.current,
      );
      if (!relativeResult) {
        setSlashMenu(null);
        return;
      }
      const result = {
        ...relativeResult,
        from: lineFrom + relativeResult.from,
        to: lineFrom + relativeResult.to,
      };
      closeAtMenu();
      const currentIndex =
        preferredIndex ?? slashMenuRef.current?.selectedIndex ?? 0;
      const selectedIndex = Math.max(
        0,
        Math.min(currentIndex, result.items.length - 1),
      );
      setSlashMenu({ ...result, selectedIndex });
    },
    [closeAtMenu, setSlashMenu],
  );

  const refreshSlashMenuForMobile = useCallback(
    (
      text: string,
      selectionStart: number,
      selectionEnd: number,
      preferredIndex?: number,
    ) => {
      if (
        disabledRef.current ||
        shellModeRef.current ||
        historyBrowseActiveRef.current ||
        expandedTextareaRef.current !== null ||
        selectionStart !== selectionEnd
      ) {
        setSlashMenu(null);
        return;
      }
      const safeCursor = Math.max(0, Math.min(selectionStart, text.length));
      const lineStart =
        safeCursor === 0 ? 0 : text.lastIndexOf('\n', safeCursor - 1) + 1;
      const nextNewline = text.indexOf('\n', safeCursor);
      const lineEnd = nextNewline === -1 ? text.length : nextNewline;
      refreshSlashMenuForLine(
        text.slice(lineStart, lineEnd),
        lineStart,
        safeCursor - lineStart,
        preferredIndex,
      );
    },
    [refreshSlashMenuForLine, setSlashMenu],
  );

  // 【補足】スラッシュメニューを明示的に開く（例: タッチ端末の "/" キーやボタンから）。
  // 入力が空なら "/" を自動挿入してから開く。既に "/" 以外の入力があれば開かずに false を返す。
  const openSlashMenu = useCallback(() => {
    const view = viewRef.current;
    if (
      (!view && !isTouchComposer) ||
      disabledRef.current ||
      shellModeRef.current ||
      historyBrowseActiveRef.current
    ) {
      return false;
    }
    if (!view) {
      if (expandedTextareaRef.current !== null) return false;
      closeAtMenu();
      const currentText = mobileTextRef.current;
      const [, end] = getMobileSelection(
        mobileTextareaRef.current,
        currentText,
      );
      let cursor = end;
      const lineStart =
        cursor === 0 ? 0 : currentText.lastIndexOf('\n', cursor - 1) + 1;
      const nextNewline = currentText.indexOf('\n', cursor);
      const lineEnd = nextNewline === -1 ? currentText.length : nextNewline;
      let lineText = currentText.slice(lineStart, lineEnd);
      let activeLineStart = lineStart;
      if (!lineText.startsWith('/')) {
        if (currentText.length > 0) return false;
        cursor = 1;
        lineText = '/';
        activeLineStart = 0;
        mobileSelectionRef.current = [1, 1];
        pendingMobileCaretRef.current = 1;
        setMobileText('/');
      }
      const relativeResult = getSlashCommandCompletionResult(
        lineText,
        cursor - activeLineStart,
        commandsRef.current,
        skillsRef.current,
        languageRef.current,
        tRef.current,
        slashCommandCategoryOrderRef.current ?? DEFAULT_COMMAND_CATEGORY_ORDER,
        allowEmptySlashMenuRef.current,
        slashArgumentCompleterRef.current,
      );
      if (!relativeResult) return false;
      dismissedSlashMenuRef.current = null;
      dismissedMobileSlashVersionRef.current = null;
      setSlashMenu({
        ...relativeResult,
        from: activeLineStart + relativeResult.from,
        to: activeLineStart + relativeResult.to,
        selectedIndex: 0,
      });
      mobileTextareaRef.current?.focus();
      return true;
    }
    closeAtMenu();
    let cursor = view.state.selection.main.head;
    const line = view.state.doc.lineAt(cursor);
    if (!line.text.startsWith('/')) {
      if (view.state.doc.length > 0) return false;
      view.dispatch({
        changes: { from: cursor, to: cursor, insert: '/' },
        selection: { anchor: cursor + 1 },
        scrollIntoView: true,
      });
      cursor += 1;
    }
    const result = getSlashCommandCompletionResult(
      view.state.doc.toString(),
      cursor,
      commandsRef.current,
      skillsRef.current,
      languageRef.current,
      tRef.current,
      slashCommandCategoryOrderRef.current ?? DEFAULT_COMMAND_CATEGORY_ORDER,
      allowEmptySlashMenuRef.current,
      slashArgumentCompleterRef.current,
    );
    if (!result) return false;
    dismissedSlashMenuRef.current = null;
    dismissedMobileSlashVersionRef.current = null;
    setSlashMenu({
      ...result,
      selectedIndex: 0,
    });
    view.focus();
    return true;
  }, [
    closeAtMenu,
    getMobileSelection,
    isTouchComposer,
    setMobileText,
    setSlashMenu,
  ]);

  const closeAtMenuIfOpenFn = atMenu.closeIfOpen;
  const closeAtMenuIfOpen = useCallback(() => {
    const result = closeAtMenuIfOpenFn();
    if (!result) return false;
    if (result === 'closed') {
      clearAutoAtTriggerIfIntact();
    }
    return true;
  }, [clearAutoAtTriggerIfIntact, closeAtMenuIfOpenFn]);

  const refreshSlashMenuForView = useCallback(
    (view: EditorView | null, preferredIndex?: number) => {
      if (!view) {
        setSlashMenu(null);
        return;
      }
      const selection = view.state.selection.main;
      if (!selection.empty) {
        setSlashMenu(null);
        return;
      }
      const line = view.state.doc.lineAt(selection.head);
      refreshSlashMenuForLine(
        line.text,
        line.from,
        selection.head - line.from,
        preferredIndex,
      );
    },
    [refreshSlashMenuForLine, setSlashMenu],
  );

  // New argument data (a workspace's sessions arrived): recompute the menu
  // for a command being typed.
  // 引数データが新しく届いた（ワークスペースのセッション一覧が到着した等）場合、入力中のコマンドの
  // メニューを再計算する。
  // 【補足】ただしエディタにフォーカスがあり、ユーザーがメニューを閉じていない（dismissed でない）場合に限る。
  useEffect(() => {
    if (!slashArgumentCompleter) return;
    const view = viewRef.current;
    if (!view) {
      if (
        !isTouchComposer ||
        expandedTextareaRef.current !== null ||
        dismissedMobileSlashVersionRef.current === mobileTextVersionRef.current
      ) {
        return;
      }
      const el = mobileTextareaRef.current;
      if (!el || el.ownerDocument.activeElement !== el) return;
      const text = mobileTextRef.current;
      const [start, end] = getMobileSelection(el, text);
      if (start !== end) return;
      const safeCursor = Math.max(0, Math.min(start, text.length));
      const lineStart =
        safeCursor === 0 ? 0 : text.lastIndexOf('\n', safeCursor - 1) + 1;
      if (slashArgumentCompleter(text.slice(lineStart, safeCursor))) {
        refreshSlashMenuForMobile(text, start, end);
      }
      return;
    }
    if (!view.hasFocus || dismissedSlashMenuRef.current === view.state.doc)
      return;
    const { head } = view.state.selection.main;
    const line = view.state.doc.lineAt(head);
    if (slashArgumentCompleter(line.text.slice(0, head - line.from))) {
      refreshSlashMenuForView(view);
    }
  }, [
    getMobileSelection,
    isTouchComposer,
    refreshSlashMenuForMobile,
    refreshSlashMenuForView,
    slashArgumentCompleter,
  ]);

  // 【補足】メニューを閉じた時点の文書（イミュータブルな doc オブジェクト）またはモバイル本文の版番号を
  // 覚えておき、同じ内容のままならメニューを自動で再表示しない。編集すると doc が変わり再び開けるようになる。
  const closeSlashMenu = useCallback(() => {
    dismissedSlashMenuRef.current = viewRef.current?.state.doc ?? null;
    dismissedMobileSlashVersionRef.current = isTouchComposer
      ? mobileTextVersionRef.current
      : null;
    setSlashMenu(null);
  }, [isTouchComposer, setSlashMenu]);

  const selectSlashCompletion = useCallback(
    (index: number) => {
      const current = slashMenuRef.current;
      if (!current || index < 0 || index >= current.items.length) {
        return false;
      }
      if (current.selectedIndex === index) return true;
      setSlashMenu({ ...current, selectedIndex: index });
      return true;
    },
    [setSlashMenu],
  );

  const moveSlashCompletionSelection = useCallback(
    (direction: 'up' | 'down') => {
      const current = slashMenuRef.current;
      if (!current) return false;
      const nextIndex = nextSlashSelectionIndex(
        current.selectedIndex,
        current.items.length,
        direction,
      );
      if (nextIndex === null) return false;
      setSlashMenu({ ...current, selectedIndex: nextIndex });
      return true;
    },
    [setSlashMenu],
  );

  // 【補足】スラッシュメニューの候補を確定し、範囲 [from, to) を候補の apply 文字列で置き換える。
  // submit が true で、自動送信が有効、候補が autoSubmit 指定、かつコマンドが下書き全体を置き換える
  // （他に入力が無い）場合は、そのまま送信する。
  const acceptSlashCompletion = useCallback(
    (index?: number, submit = false) => {
      const view = viewRef.current;
      const current = slashMenuRef.current;
      if ((!view && !isTouchComposer) || !current) return false;
      const item = current.items[index ?? current.selectedIndex];
      if (!item) return false;
      if (!view) {
        const currentText = mobileTextRef.current;
        const from = Math.max(0, Math.min(current.from, currentText.length));
        const to = Math.max(from, Math.min(current.to, currentText.length));
        const commandReplacesEntireDraft =
          from === 0 && to === currentText.length;
        const nextText =
          currentText.slice(0, from) + item.apply + currentText.slice(to);
        const nextCaret = from + item.apply.length;
        historyBrowseActiveRef.current = false;
        dismissedMobileSlashVersionRef.current = null;
        mobileSelectionRef.current = [nextCaret, nextCaret];
        if (nextText !== currentText) {
          pendingMobileCaretRef.current = nextCaret;
          setMobileText(nextText);
        } else {
          pendingMobileCaretRef.current = null;
          mobileTextareaRef.current?.setSelectionRange(nextCaret, nextCaret);
        }
        refreshSlashMenuForMobile(nextText, nextCaret, nextCaret, 0);
        mobileTextareaRef.current?.focus();
        if (
          submit &&
          autoSubmitSlashCommands &&
          item.autoSubmit &&
          commandReplacesEntireDraft
        ) {
          submitTextRef.current(null);
        }
        return true;
      }
      const commandReplacesEntireDraft =
        current.from === 0 && current.to === view.state.doc.length;
      view.dispatch({
        changes: { from: current.from, to: current.to, insert: item.apply },
        selection: { anchor: current.from + item.apply.length },
        scrollIntoView: true,
      });
      view.focus();
      if (
        submit &&
        autoSubmitSlashCommands &&
        item.autoSubmit &&
        commandReplacesEntireDraft
      ) {
        submitTextRef.current(view);
      }
      return true;
    },
    [
      autoSubmitSlashCommands,
      isTouchComposer,
      refreshSlashMenuForMobile,
      setMobileText,
    ],
  );

  // Track whether editor has content for send button state
  // 送信ボタンの状態のため、エディタに内容があるかを追跡する
  const [hasContent, setHasContent] = useState(false);
  const hasContentRef = useRef(false);
  const updateHasContent = useCallback((next: boolean) => {
    if (hasContentRef.current === next) return;
    hasContentRef.current = next;
    setHasContent(next);
  }, []);

  // 【補足】共有下書きセッションとの橋渡し関数群（毎描画で ref に最新の実装を代入している）。
  // - readDraftContent: 現在のエディタ（またはモバイル本文）から下書き内容を読み取る。
  // - publishDraftContent: 自分の変更を共有セッションへ公開する（共有反映中・履歴閲覧中・キー不一致なら公開しない）。
  // - publishDraftIngestion: 取り込み中バッチ数を共有セッションへ通知する。
  // - applySharedDraft: 他のコンポーザーからの変更を自分へ反映する。change の種類:
  //   オブジェクト = 遅延解析したカスタム参照の追加 / 'content' = 本文・タグの置き換え /
  //   それ以外（'attachments' / 'clear'）= 添付の反映。反映中は applyingSharedDraftRef で再公開を防ぐ。
  //   Transaction.addToHistory.of(false) で、同期による変更を Undo 履歴に積まない。
  readDraftContentRef.current = () => ({
    text: viewRef.current?.state.doc.toString() ?? mobileTextRef.current,
    inlineTags: viewRef.current
      ? getInlineComposerTagPlacements(viewRef.current)
      : [],
    tags: composerTagsRef.current,
    inputAnnotations: restoredInputAnnotationsRef.current,
  });
  publishDraftContentRef.current = () => {
    const shared = sharedDraftRef.current;
    if (
      applyingSharedDraftRef.current ||
      historyBrowseActiveRef.current ||
      shared?.session.key !== draftIdentityRef.current.storageKey
    )
      return;
    shared?.session.setContent(
      {
        ...readDraftContentRef.current(),
        pendingCustomReferences: shared.session.content.pendingCustomReferences,
      },
      shared.listener,
    );
  };
  publishDraftIngestionRef.current = () => {
    const shared = sharedDraftRef.current;
    if (shared?.session.key === draftIdentityRef.current.storageKey)
      shared?.session.setIngestionCount(
        shared.listener,
        imageIngestionLaneRef.current.pendingBatches,
      );
  };
  applySharedDraftRef.current = (session, change, moveCursorToEnd) => {
    if (session.key !== draftIdentityRef.current.storageKey) return;
    if (typeof change === 'object') {
      const view = viewRef.current;
      if (!view || historyBrowseActiveRef.current) return;
      applyingSharedDraftRef.current = true;
      try {
        view.dispatch({
          effects: change.addedReferences.map(({ start, end, tag }) =>
            addInlineTagEffect.of({
              from: start,
              to: end,
              tag: resolveComposerTagIcon(tag),
            }),
          ),
          annotations: Transaction.addToHistory.of(false),
        });
      } finally {
        applyingSharedDraftRef.current = false;
      }
      return;
    }
    if (change === 'content') {
      const draft =
        isTouchComposer && persistFileReferencesRef.current
          ? {
              ...session.content,
              ...hoistInlineDraftReferences(session.content),
            }
          : session.content;
      applyingSharedDraftRef.current = true;
      try {
        historyBrowseActiveRef.current = false;
        searchModeRef.current = false;
        setSearchMode(false);
        searchDraftRef.current = draft.text;
        composerTagsRef.current = draft.tags;
        setComposerTagsState(draft.tags);
        restoredInputAnnotationsRef.current = draft.inputAnnotations;
        const view = viewRef.current;
        if (view) {
          const textChanged =
            moveCursorToEnd || view.state.doc.toString() !== draft.text;
          skipNextRestoredAnnotationMappingRef.current = textChanged;
          view.dispatch({
            ...(textChanged
              ? {
                  changes: {
                    from: 0,
                    to: view.state.doc.length,
                    insert: draft.text,
                  },
                  selection: {
                    anchor: moveCursorToEnd
                      ? draft.text.length
                      : Math.min(
                          view.state.selection.main.anchor,
                          draft.text.length,
                        ),
                    head: moveCursorToEnd
                      ? draft.text.length
                      : Math.min(
                          view.state.selection.main.head,
                          draft.text.length,
                        ),
                  },
                }
              : {}),
            effects: [
              clearInlineTagsEffect.of(),
              ...draft.inlineTags.map(({ start, end, tag }) =>
                addInlineTagEffect.of({
                  from: start,
                  to: end,
                  tag: resolveComposerTagIcon(tag),
                }),
              ),
            ],
            annotations: moveCursorToEnd
              ? undefined
              : Transaction.addToHistory.of(false),
          });
        } else if (isTouchComposer && mobileTextRef.current !== draft.text) {
          setMobileText(draft.text);
          mobileSelectionRef.current = [draft.text.length, draft.text.length];
          pendingMobileCaretRef.current = null;
          setSlashMenu(null);
          restoredInputAnnotationsRef.current = draft.inputAnnotations;
        }
      } finally {
        applyingSharedDraftRef.current = false;
      }
    } else if (attachmentsEnabledRef.current) {
      if (change === 'clear') resetImageIngestion();
      const attachments = session.attachments;
      pastedImagesRef.current = attachments.images;
      pastedFilesRef.current = attachments.files;
      setPastedImages(attachments.images);
      setPastedFiles(attachments.files);
      setPendingImageBatchCount(session.pendingBatches);
      activeDraftAttachmentRestoreRef.current = session.restoring
        ? session
        : null;
      setDraftAttachmentsRestoring(session.restoring);
    }
  };

  // Update hasContent when tags or images change
  // タグや画像が変わったら hasContent を更新する
  // 【補足】フォローアップ提案が表示されていれば、本文が空でも「内容あり」（提案をそのまま送れる）とする。
  useEffect(() => {
    const view = viewRef.current;
    const text = view ? view.state.doc.toString() : mobileText;
    const followupCompletion = getFollowupCompletion(
      text,
      followupState?.isVisible ? followupState.suggestion : null,
    );
    updateHasContent(
      text.trim().length > 0 ||
        !!followupCompletion ||
        composerTags.length > 0 ||
        pastedImages.length > 0 ||
        pastedFiles.length > 0,
    );
  }, [
    composerTags,
    pastedImages,
    pastedFiles,
    mobileText,
    followupState?.isVisible,
    followupState?.suggestion,
    updateHasContent,
  ]);

  // 【補足】入力履歴をデーモン側（リモート）とも同期するかどうか。対象ワークスペースが決まっていて、
  // かつローカル履歴のストレージキーがそのワークスペースのキーと一致する場合に有効。
  // 履歴本体（ローカル保存・上下移動・逆方向検索）は ../hooks/useInputHistory.ts が担う。
  const remoteHistoryEnabled =
    inputHistoryTarget !== undefined &&
    ((defaultPrimaryScopeRef.current &&
      inputHistoryTarget.workspaceId === undefined) ||
      promptHistoryStorageKey ===
        getPromptHistoryStorageKey(inputHistoryTarget.workspaceCwd));
  const remoteHistoryEnabledRef = useRef(remoteHistoryEnabled);
  remoteHistoryEnabledRef.current = remoteHistoryEnabled;
  const shellRemoteHistoryEnabled =
    shellModeEnabled &&
    inputHistoryTarget !== undefined &&
    ((defaultPrimaryScopeRef.current &&
      inputHistoryTarget.workspaceId === undefined) ||
      shellHistoryStorageKey ===
        getShellHistoryStorageKey(inputHistoryTarget.workspaceCwd));
  const promptHistory = useInputHistory(
    promptHistoryStorageKey,
    promptHistoryFallbackStorageKey,
    remoteHistoryEnabled,
  );
  const shellHistory = useInputHistory(
    shellModeEnabled ? shellHistoryStorageKey : promptHistoryStorageKey,
    shellModeEnabled
      ? shellHistoryFallbackStorageKey
      : promptHistoryFallbackStorageKey,
    shellRemoteHistoryEnabled,
  );

  const {
    push,
    applyRemoteEntries,
    getMutationVersion,
    navigateUp,
    navigateDown,
    endNavigation,
    isNavigating,
    reset,
    getReverseMatches,
    getLastEntry,
    resetSearch,
  } = promptHistory;
  const historyActionsRef = useRef({
    push,
    applyRemoteEntries,
    getMutationVersion,
    navigateUp,
    navigateDown,
    isNavigating,
    reset,
    getReverseMatches,
    getLastEntry,
    resetSearch,
  });
  historyActionsRef.current = {
    push,
    applyRemoteEntries,
    getMutationVersion,
    navigateUp,
    navigateDown,
    isNavigating,
    reset,
    getReverseMatches,
    getLastEntry,
    resetSearch,
  };
  const shellHistoryActionsRef = useRef(shellHistory);
  shellHistoryActionsRef.current = shellHistory;
  const getSearchMatches = useCallback(
    (query: string) => {
      const isShellMode = shellModeRef.current;
      const history = isShellMode
        ? shellHistoryActionsRef.current
        : historyActionsRef.current;
      const matches = history.getReverseMatches(query);
      // The touch backend has no slash completion menu, so the history panel
      // is the only touch path that can recall a submitted slash command;
      // the desktop panel keeps hiding them (its slash menu re-offers them).
      // タッチ端末のバックエンドにはスラッシュ補完メニューが無いので、送信済みのスラッシュコマンドを
      // 呼び戻せるタッチ端末の経路は履歴パネルだけ。デスクトップのパネルでは引き続き隠す
      // （スラッシュメニューが再び候補として出すため）。
      return isShellMode || isTouchComposer
        ? matches
        : matches.filter((item) => !item.trimStart().startsWith('/'));
    },
    [isTouchComposer],
  );
  const getSearchMatchesRef = useRef(getSearchMatches);
  getSearchMatchesRef.current = getSearchMatches;

  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const inputHistoryTargetRef = useRef(inputHistoryTarget);
  inputHistoryTargetRef.current = inputHistoryTarget;
  const inputHistoryTargetKey = inputHistoryTarget?.targetKey;
  // 【補足】リモート履歴同期の状態:
  // - remoteHistoryEtagRef: 種別ごとの ETag（If-None-Match 用）。対象が変わったらリセット。
  // - remoteHistoryTargetVersionRef: 対象ワークスペースが変わるたびに増える版番号（古い応答の判別用）。
  // - remoteHistoryInFlightRef / PendingRef: 種別ごとの実行中リクエストと「実行中に再要求があった」フラグ。
  // - remoteHistoryFocusAtRef: フォーカス復帰時の同期を 1.5 秒間隔に間引くための時刻。
  const remoteHistoryEtagRef = useRef<{
    targetKey?: string;
    workspaceCwd?: string;
    prompt?: string;
    shell?: string;
  }>({});
  const remoteHistoryTargetVersionRef = useRef({
    targetKey: inputHistoryTargetKey,
    workspaceCwd: inputHistoryTarget?.workspaceCwd,
    version: 0,
  });
  if (
    remoteHistoryTargetVersionRef.current.targetKey !== inputHistoryTargetKey ||
    remoteHistoryTargetVersionRef.current.workspaceCwd !==
      inputHistoryTarget?.workspaceCwd
  ) {
    remoteHistoryTargetVersionRef.current = {
      targetKey: inputHistoryTargetKey,
      workspaceCwd: inputHistoryTarget?.workspaceCwd,
      version: remoteHistoryTargetVersionRef.current.version + 1,
    };
  }
  const remoteHistoryInFlightRef = useRef<{
    prompt?: { targetKey: string; targetVersion: number };
    shell?: { targetKey: string; targetVersion: number };
  }>({});
  const remoteHistoryPendingRef = useRef<{
    prompt?: boolean;
    shell?: boolean;
  }>({});
  const remoteHistoryFocusAtRef = useRef(0);

  // 【補足】デーモンからワークスペースの入力履歴を取得してローカル履歴にマージする（ベストエフォート）。
  // 1. 対象ワークスペースとローカルのストレージキーが一致しなければ何もしない。
  // 2. 同じ種別・同じ対象のリクエストが実行中なら「保留」フラグだけ立てて戻る（多重リクエスト防止）。
  // 3. ETag 付きで取得し、未変更（notModified）なら何もしない。
  // 4. 取得中にローカルで push があった（mutationVersion が変化）なら適用しない（新しい入力を上書きしないため）。
  // 5. 適用して変化があり履歴検索中なら、検索結果も更新する。
  // 6. finally で、保留フラグが立っていればもう一度同期する。
  const syncRemoteHistory = useCallback(
    async (kind: DaemonInputHistoryKind) => {
      const target = inputHistoryTargetRef.current;
      const loadInputHistory = workspaceRef.current?.actions?.loadInputHistory;
      if (!target || typeof loadInputHistory !== 'function') return;
      const implicitPrimaryScope =
        defaultPrimaryScopeRef.current && target.workspaceId === undefined;
      if (
        !implicitPrimaryScope &&
        ((kind === 'prompt' &&
          getPromptHistoryStorageKey(target.workspaceCwd) !==
            getPromptHistoryStorageKey(storageScopeRef.current)) ||
          (kind === 'shell' &&
            getShellHistoryStorageKey(target.workspaceCwd) !==
              getShellHistoryStorageKey(storageScopeRef.current)))
      ) {
        return;
      }
      if (
        remoteHistoryEtagRef.current.targetKey !== target.targetKey ||
        remoteHistoryEtagRef.current.workspaceCwd !== target.workspaceCwd
      ) {
        remoteHistoryEtagRef.current = {
          targetKey: target.targetKey,
          workspaceCwd: target.workspaceCwd,
        };
        remoteHistoryInFlightRef.current = {};
        remoteHistoryPendingRef.current = {};
      }
      const targetVersion = remoteHistoryTargetVersionRef.current.version;
      const active = remoteHistoryInFlightRef.current[kind];
      if (
        active?.targetKey === target.targetKey &&
        active.targetVersion === targetVersion
      ) {
        remoteHistoryPendingRef.current[kind] = true;
        return;
      }
      const history =
        kind === 'shell'
          ? shellHistoryActionsRef.current
          : historyActionsRef.current;
      const mutationVersion = history.getMutationVersion();
      const ifNoneMatch = remoteHistoryEtagRef.current[kind];
      // A key can repeat after an A → B → A switch, so route completion by
      // the immutable request identity, not just by its workspace key.
      // A → B → A と切り替えると同じキーが再び現れ得るので、完了処理の振り分けはワークスペースキー
      // だけでなく、変更されないリクエストの同一性（オブジェクト参照）で行う。
      const request = {
        targetKey: target.targetKey,
        targetVersion,
      };
      const isCurrentRequest = () =>
        remoteHistoryInFlightRef.current[kind] === request &&
        remoteHistoryTargetVersionRef.current.version === targetVersion &&
        inputHistoryTargetRef.current?.targetKey === target.targetKey &&
        inputHistoryTargetRef.current?.workspaceCwd === target.workspaceCwd;
      remoteHistoryInFlightRef.current[kind] = request;
      remoteHistoryPendingRef.current[kind] = false;
      try {
        const result = await loadInputHistory({
          kind,
          workspaceId: target.workspaceId,
          ...(ifNoneMatch ? { ifNoneMatch } : {}),
        });
        if (!isCurrentRequest()) return;
        if (result.notModified) return;
        if (history.getMutationVersion() !== mutationVersion) {
          // A local push occurred while this GET was in flight; skip applying
          // and leave the cached ETag unset so the next refresh sees the update.
          // この GET の実行中にローカルで push が起きた。適用はせず、キャッシュ済み ETag も更新しないことで、
          // 次回の更新でその変更が見えるようにする。
          return;
        }
        if (result.revision) {
          remoteHistoryEtagRef.current[kind] = `"v1:${result.revision}"`;
        }
        const changed = history.applyRemoteEntries(
          result.entries,
          mutationVersion,
          result.revision,
        );
        if (
          changed &&
          searchModeRef.current &&
          (kind === 'shell') === shellModeRef.current
        ) {
          const nextMatches = getSearchMatchesRef.current(
            searchQueryRef.current,
          );
          setSearchMatches(nextMatches);
          setSearchActiveIndex((index) =>
            nextMatches.length === 0
              ? 0
              : Math.min(index, nextMatches.length - 1),
          );
        }
      } catch {
        // Best-effort sync; keep localStorage history working offline.
        // ベストエフォートの同期。オフラインでも localStorage の履歴は動き続けるようにする。
      } finally {
        if (remoteHistoryInFlightRef.current[kind] === request) {
          remoteHistoryInFlightRef.current[kind] = undefined;
          if (
            remoteHistoryPendingRef.current[kind] &&
            remoteHistoryTargetVersionRef.current.version === targetVersion &&
            inputHistoryTargetRef.current?.targetKey === target.targetKey &&
            inputHistoryTargetRef.current?.workspaceCwd === target.workspaceCwd
          ) {
            remoteHistoryPendingRef.current[kind] = false;
            void syncRemoteHistoryRef.current(kind);
          }
        }
      }
    },
    [],
  );
  const syncRemoteHistoryRef = useRef(syncRemoteHistory);
  syncRemoteHistoryRef.current = syncRemoteHistory;

  // 【補足】リモート履歴を同期するタイミング: 対象が決まったとき（prompt）、シェルモードに入ったとき（shell）、
  // ウィンドウが前面に戻ったとき（focus / visibilitychange）、別経路（sidechannel）で同じセッションに
  // プロンプトが送られたとき。void は Promise を意図的に待たないことを示す。
  useEffect(() => {
    if (!inputHistoryTargetKey) return;
    void syncRemoteHistory('prompt');
  }, [
    inputHistoryTargetKey,
    inputHistoryTarget?.workspaceCwd,
    syncRemoteHistory,
  ]);

  useEffect(() => {
    if (!inputHistoryTargetKey || !shellMode) return;
    void syncRemoteHistory('shell');
  }, [
    inputHistoryTargetKey,
    inputHistoryTarget?.workspaceCwd,
    shellMode,
    syncRemoteHistory,
  ]);

  useEffect(() => {
    if (!inputHistoryTargetKey || typeof window === 'undefined') return;
    const onForeground = () => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'hidden'
      ) {
        return;
      }
      const now = Date.now();
      if (now - remoteHistoryFocusAtRef.current < 1500) return;
      remoteHistoryFocusAtRef.current = now;
      void syncRemoteHistory(shellModeRef.current ? 'shell' : 'prompt');
    };
    window.addEventListener('focus', onForeground);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onForeground);
    }
    return () => {
      window.removeEventListener('focus', onForeground);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onForeground);
      }
    };
  }, [
    inputHistoryTargetKey,
    inputHistoryTarget?.workspaceCwd,
    syncRemoteHistory,
  ]);

  useEffect(() => {
    if (!inputHistoryTargetKey || !sessionId) return;
    return subscribeSidechannelRemotePrompt((event) => {
      if (event.sessionId !== sessionId) return;
      void syncRemoteHistory(event.kind);
    });
  }, [
    inputHistoryTargetKey,
    inputHistoryTarget?.workspaceCwd,
    sessionId,
    syncRemoteHistory,
  ]);

  // 【補足】履歴検索 UI を開く。現在の入力を searchDraftRef に退避し（キャンセル時に戻す）、
  // 空クエリでの一致一覧を表示し、ついでにリモート履歴も同期する。
  const openHistorySearch = useCallback(() => {
    if (disabledRef.current) return;
    const view = viewRef.current;
    if (!view && !isTouchComposer) return;
    saveCurrentDraftRef.current();
    closeSlashMenu();
    closeAtMenu();
    const query = view ? view.state.doc.toString() : mobileTextRef.current;
    searchDraftRef.current = query;
    setSearchMode(true);
    setSearchQuery('');
    const history = shellModeRef.current
      ? shellHistoryActionsRef.current
      : historyActionsRef.current;
    setSearchMatches(getSearchMatches(''));
    setSearchActiveIndex(0);
    history.resetSearch();
    void syncRemoteHistoryRef.current(
      shellModeRef.current ? 'shell' : 'prompt',
    );
  }, [closeAtMenu, closeSlashMenu, getSearchMatches, isTouchComposer]);
  const openHistorySearchRef = useRef(openHistorySearch);
  openHistorySearchRef.current = openHistorySearch;

  useEffect(() => {
    if (searchMode) searchInputRef.current?.focus();
  }, [searchMode]);

  const handleMobileChange = useCallback(
    (event: React.ChangeEvent<HTMLTextAreaElement>) => {
      // Mirror the CodeMirror updateListener: a genuine edit ends history
      // browsing so the draft starts persisting again. Programmatic restores
      // go through setMobileText, never this handler.
      // CodeMirror の updateListener と同じく、本当の編集で履歴閲覧を終了し、下書きの永続化を再開する。
      // プログラムによる復元は setMobileText を通り、このハンドラは通らない。
      historyBrowseActiveRef.current = false;
      dismissedMobileSlashVersionRef.current = null;
      pendingMobileCaretRef.current = null;
      const target = event.target;
      const nextValue = target.value;
      setMobileText(nextValue);
      if (target === expandedTextareaRef.current) {
        setSlashMenu(null);
        return;
      }
      const start = target.selectionStart ?? nextValue.length;
      const end = target.selectionEnd ?? start;
      mobileSelectionRef.current = [start, end];
      refreshSlashMenuForMobile(nextValue, start, end);
    },
    [refreshSlashMenuForMobile, setMobileText, setSlashMenu],
  );

  const handleMobileSelect = useCallback(
    (event: React.SyntheticEvent<HTMLTextAreaElement>) => {
      const target = event.currentTarget;
      if (target === expandedTextareaRef.current) return;
      const start = target.selectionStart ?? target.value.length;
      const end = target.selectionEnd ?? start;
      const [prevStart, prevEnd] = mobileSelectionRef.current;
      mobileSelectionRef.current = [start, end];
      if (start === prevStart && end === prevEnd) return;
      refreshSlashMenuForMobile(target.value, start, end);
    },
    [refreshSlashMenuForMobile],
  );

  // 【補足】モバイル textarea のキー処理（スラッシュメニューが開いているときだけ介入する）。
  // IME 変換中（isComposing / keyCode 229）は何もしない。Esc で閉じる、↑↓で選択、Tab で確定、
  // Enter で確定（＋条件を満たせば自動送信）。候補 0 件の Enter は改行を挿入させない。
  const handleMobileKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.currentTarget === expandedTextareaRef.current) return;
      if (
        composingRef.current ||
        event.nativeEvent.isComposing ||
        event.keyCode === 229
      ) {
        return;
      }
      const current = slashMenuRef.current;
      if (!current) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        closeSlashMenu();
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        moveSlashCompletionSelection('up');
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        moveSlashCompletionSelection('down');
        return;
      }
      if (event.key === 'Tab') {
        if (acceptSlashCompletion()) {
          event.preventDefault();
        }
        return;
      }
      if (
        event.key === 'Enter' &&
        !event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey
      ) {
        if (acceptSlashCompletion(undefined, true)) {
          event.preventDefault();
        } else if (current.items.length === 0) {
          event.preventDefault();
        }
      }
    },
    [acceptSlashCompletion, closeSlashMenu, moveSlashCompletionSelection],
  );

  const handleMobileBlur = useCallback(
    (
      _event?: React.FocusEvent<HTMLTextAreaElement>,
      options?: { keepSlashMenu?: boolean },
    ) => {
      saveCurrentDraftRef.current();
      if (!options?.keepSlashMenu) {
        closeSlashMenu();
      }
    },
    [closeSlashMenu],
  );

  // 【補足】setMobileText で本文を変えた後、DOM に反映された直後（描画前）に予約しておいたキャレット位置を
  // 適用する。useLayoutEffect は useEffect と違い、ブラウザの描画前に同期的に実行される。
  useLayoutEffect(() => {
    if (!isTouchComposer) return;
    const caret = pendingMobileCaretRef.current;
    if (caret === null) return;
    pendingMobileCaretRef.current = null;
    const el = mobileTextareaRef.current;
    if (!el || el.value !== mobileText) return;
    el.setSelectionRange(caret, caret);
  }, [isTouchComposer, mobileText]);

  // Grow to the content's height and let CSS max-height apply the cap,
  // including percentage bounds and host overrides. Parsing a CSS percentage
  // as pixels would incorrectly constrain the textarea.
  // 内容の高さまで伸ばし、上限は CSS の max-height に任せる（パーセント指定やホストの上書きも含む）。
  // CSS のパーセント値をピクセルとして解釈すると、textarea を誤って制限してしまう。
  // 【補足】CSS の field-sizing: content に対応したブラウザでは、JS での高さ計算を行わない。
  useEffect(() => {
    if (!isTouchComposer) return;
    const el = mobileTextareaRef.current;
    if (!el) return;
    if (
      typeof CSS !== 'undefined' &&
      CSS.supports?.('field-sizing', 'content')
    ) {
      el.style.height = '';
      return;
    }
    el.style.height = 'auto';
    if (el.scrollHeight > 0) {
      el.style.height = `${el.scrollHeight}px`;
    }
  }, [isTouchComposer, mobileText]);

  // 【補足】送信時に使うフォローアップ提案。提案が表示中で、添付が無い場合のみ有効。
  const getFollowupCompletionForSubmit = (text: string) => {
    const followup = followupStateRef.current;
    return followup?.isVisible &&
      pastedImagesRef.current.length === 0 &&
      pastedFilesRef.current.length === 0
      ? getFollowupCompletion(text, followup.suggestion)
      : null;
  };

  // Lives in the render scope (not the editor-creation effect) so the mobile
  // textarea backend, which never instantiates an EditorView, can reuse the
  // exact same submit pipeline with `view === null`.
  // エディタ生成の effect ではなく描画スコープに置いている。EditorView を一切作らないモバイル textarea
  // バックエンドでも、`view === null` としてまったく同じ送信パイプラインを再利用できるようにするため。
  // 【補足】送信の中核処理。戻り値 true は「送信処理を引き受けた（ブロック・拒否含む）」の意味【推測】。
  // 大まかな流れ:
  // 1. 確定処理中・送信ガードに引っかかる場合は何もしない。
  // 2. 本文（またはフォローアップ提案や上書きテキスト）を前後の空白を除いて取り出し、
  //    インラインタグの位置を先頭空白の分だけずらす。
  // 3. 添付が無効なのに添付がある場合は、添付を破棄して警告する。
  // 4. 以降（下の続き）で、空入力の判定、履歴への追加、onSubmit 呼び出し、下書きのクリアなどを行う。
  const submitComposerText = (
    view: EditorView | null,
    textOverride?: string,
    tagsOverride?: readonly WebShellComposerTag[],
    suppressFollowupCompletion = false,
  ) => {
    // A programmatic submit landing inside the finalization window is
    // dropped like any other reentrant submit; otherwise the flush
    // continuation would submit a second time after it.
    // 確定処理の実行中に来たプログラムからの送信は、他の再入送信と同様に捨てる。そうしないと、
    // 確定処理の後続（flush の続き）がその後にもう一度送信してしまう。
    if (submitPreparingRef.current) {
      return true;
    }
    if (submitGuardsBlock()) {
      return true;
    }
    if (textOverride === undefined && !historyBrowseActiveRef.current) {
      restoreDeferredDraftReferences();
    }
    const inlineTags =
      tagsOverride === undefined && view
        ? getInlineComposerTagPlacements(view)
        : [];
    const editorText = view ? view.state.doc.toString() : mobileTextRef.current;
    const followupCompletion =
      textOverride === undefined &&
      !suppressFollowupCompletion &&
      inlineTags.length === 0
        ? getFollowupCompletionForSubmit(editorText)
        : null;
    const sourceText = textOverride ?? followupCompletion ?? editorText;
    // Slash-command completions stay editable on touch before a deliberate submit.
    // タッチ端末では、スラッシュコマンドの提案は意図的に送信される前まで編集可能なままにする。
    // 【補足】つまり送信操作では送らず、提案をテキストとして入力欄に取り込むだけにする。
    if (
      view === null &&
      followupCompletion &&
      followupCompletion !== editorText &&
      /^\s*\//.test(followupCompletion)
    ) {
      const editor = expandedTextareaRef.current ?? mobileTextareaRef.current;
      // Accepting a prefix uses the host's insertion semantics.
      // 接頭辞（入力済み部分）からの受け入れには、ホスト側の挿入の仕方をそのまま使う。
      editor?.setSelectionRange(0, editorText.length);
      onAcceptFollowupRef.current?.('tab');
      return true;
    }
    const leadingTrimLength = sourceText.length - sourceText.trimStart().length;
    const rawText = sourceText.trim();
    const normalizedInlineTags =
      textOverride === undefined && followupCompletion === null
        ? inlineTags
            .map((placement) => ({
              ...placement,
              start: placement.start - leadingTrimLength,
              end: placement.end - leadingTrimLength,
            }))
            .filter((placement) => placement.end > 0)
            .map((placement) => ({
              ...placement,
              start: Math.max(0, placement.start),
            }))
        : [];
    const tags = tagsOverride ?? composerTagsRef.current;
    const images = pastedImagesRef.current;
    const files = pastedFilesRef.current;
    if (
      !attachmentsEnabledRef.current &&
      (images.length > 0 || files.length > 0)
    ) {
      emitImageIngestionNotice('warning', t('composerAdd.file.attachDisabled'));
      resetImageIngestion();
      forgetDraftAttachments(draftIdentityRef.current.storageKey);
      return true;
    }
    if (
      !rawText &&
      tags.length === 0 &&
      inlineTags.length === 0 &&
      images.length === 0 &&
      files.length === 0
    ) {
      return true;
    }
    const textWithInlineTags =
      tagsOverride === undefined
        ? replaceInlineTagPlacements(rawText, normalizedInlineTags)
        : rawText;
    const text = textWithInlineTags;
    const prompt = buildComposerPrompt(text, tags);
    const isShellMode = shellModeRef.current;
    const promptText = isShellMode && prompt ? `!${prompt}` : prompt;
    // Inline chip placements are offsets into the pre-substitution editor
    // document; they stay valid for `text` only while substitution preserves
    // their length, and the annotation generator validates each range (with
    // a unique-match fallback) for anything else. Shift them past the prompt
    // prefix (top tags plus the blank separator, and the shell-mode `!`) so
    // annotations land on the chips instead of earlier plain text spelled
    // the same (#12980).
    // インラインチップの配置は、置換前のエディタ文書内のオフセット。置換で長さが変わらない限り `text` に
    // 対しても有効で、それ以外は注釈生成側が各範囲を検証する（一意に一致する箇所へのフォールバックあり）。
    // これをプロンプトの接頭辞（上部タグと空行の区切り、シェルモードの `!`）の分だけ後ろへずらし、
    // 注釈が同じ綴りの手前の普通のテキストではなく、チップの位置に付くようにする（#12980）。
    const promptPrefixLength = promptText.length - text.length;
    const generatedInputAnnotations = createInputAnnotationsFromComposerTags(
      promptText,
      tags,
      normalizedInlineTags.map((placement) => ({
        start: placement.start + promptPrefixLength,
        end: placement.end + promptPrefixLength,
        tag: placement.tag,
      })),
    );
    // 【補足】生成した注釈に、復元済みの注釈（履歴や下書きから戻したもの）のうち位置と文字列が
    // 現在のプロンプトと一致するものを、重複を除いて加え、開始位置順に並べる。
    const inputAnnotations = [...generatedInputAnnotations];
    const annotationKeys = new Set(
      generatedInputAnnotations.map(
        (annotation) =>
          `${annotation.start}:${annotation.end}:${annotation.text}:${annotation.reference.id}`,
      ),
    );
    for (const annotation of restoredInputAnnotationsRef.current) {
      if (
        annotation.start < 0 ||
        annotation.end > promptText.length ||
        promptText.slice(annotation.start, annotation.end) !== annotation.text
      ) {
        continue;
      }
      const key = `${annotation.start}:${annotation.end}:${annotation.text}:${annotation.reference.id}`;
      if (annotationKeys.has(key)) continue;
      annotationKeys.add(key);
      inputAnnotations.push(annotation);
    }
    inputAnnotations.sort((left, right) => left.start - right.start);
    // 【補足】送信時点のスナップショット。onSubmit は非同期に受理（commitAccepted）されることがあるため、
    // 受理時点でコンポーザーが送信時と同じ状態か（isComposerUnchanged / isCurrentDraft）を判定できるよう
    // 送信時の参照（イミュータブルな doc、配列参照、版番号）を保存しておく。
    const submissionIdentity = {
      ...composerIdentityRef.current,
      inputHistoryTargetKey: inputHistoryTargetRef.current?.targetKey,
      inputHistoryWorkspaceCwd: inputHistoryTargetRef.current?.workspaceCwd,
    };
    const draftTextAtSubmit = editorText;
    const editorDocAtSubmit = view?.state.doc;
    const mobileTextVersionAtSubmit = mobileTextVersionRef.current;
    const composerTagsAtSubmit = composerTagsRef.current;
    const pastedImagesAtSubmit = pastedImagesRef.current;
    const pastedFilesAtSubmit = pastedFilesRef.current;
    const restoredInputAnnotationsAtSubmit =
      restoredInputAnnotationsRef.current;
    const shellModeAtSubmit = shellModeRef.current;
    const isComposerUnchanged = () =>
      viewRef.current === view &&
      (view
        ? view.state.doc === editorDocAtSubmit
        : mobileTextVersionRef.current === mobileTextVersionAtSubmit) &&
      composerTagsRef.current === composerTagsAtSubmit &&
      // Removing submitted attachments must not leave their siblings staged.
      // Any newly added object still identifies a different draft.
      // 送信済みの添付を取り除いても、その兄弟（同時に送った他の添付）が残ったままにしてはならない。
      // 新たに追加されたオブジェクトがあれば、それは別の下書きとみなす。
      pastedImagesRef.current.every((image) =>
        pastedImagesAtSubmit.includes(image),
      ) &&
      pastedFilesRef.current.every((file) =>
        pastedFilesAtSubmit.includes(file),
      ) &&
      restoredInputAnnotationsRef.current ===
        restoredInputAnnotationsAtSubmit &&
      shellModeRef.current === shellModeAtSubmit &&
      (sharedDraftRef.current?.session.pendingBatches ??
        imageIngestionLaneRef.current.pendingBatches) === 0;
    const isCurrentDraft = (options?: { allowSessionAssignment?: boolean }) =>
      isComposerUnchanged() &&
      (composerIdentityRef.current.sessionId === submissionIdentity.sessionId ||
        (options?.allowSessionAssignment === true &&
          submissionIdentity.sessionId === undefined &&
          draftAssignment.assignedSessionId !== undefined &&
          composerIdentityRef.current.sessionId ===
            draftAssignment.assignedSessionId)) &&
      composerIdentityRef.current.promptHistoryStorageKey ===
        submissionIdentity.promptHistoryStorageKey &&
      pastedImagesRef.current === pastedImagesAtSubmit &&
      pastedFilesRef.current === pastedFilesAtSubmit;
    const draftAssignment: ComposerDraftAssignment = {
      storageKey: submissionIdentity.draftStorageKey,
      editsAtSubmit: submissionIdentity.draftStorageKey
        ? composerDraftEdits.get(submissionIdentity.draftStorageKey)
        : undefined,
      canMigrate: isComposerUnchanged,
    };
    // 【補足】セッション未作成（新規タスク）の状態で送信した場合、ホストがセッションを作る処理 operation を
    // このラッパー経由で実行する。セッション ID が割り当てられたら draftAssignment に記録し、
    // 下書きを新しいセッションのキーへ移行できるようにする（draftSessionAssignmentRef 経由）。
    const retainDraftDuringSessionCreation = async (
      operation: (
        onSessionAllocated: (sessionId: string) => void,
      ) => Promise<unknown>,
    ) => {
      const onSessionAllocated = (sessionId: string) => {
        if (draftSessionAssignmentRef.current === draftAssignment)
          draftAssignment.assignedSessionId = sessionId;
      };
      if (submissionIdentity.sessionId !== undefined)
        return operation(onSessionAllocated);
      draftSessionAssignmentRef.current = draftAssignment;
      try {
        await operation(onSessionAllocated);
      } finally {
        if (draftSessionAssignmentRef.current === draftAssignment)
          draftSessionAssignmentRef.current = undefined;
      }
    };
    // 【補足】送信が受理されたときの確定処理（一度だけ実行）。
    // - スラッシュコマンドはワークスペースの入力履歴にも記録する（recordSlashHistory）。
    // - 送信元が変わっていた（アンマウント・別セッションへ切り替え等）場合: 履歴へ追加し、送信時と同じ
    //   下書きが残っていれば消して終わる（現在表示中の別の下書きには触れない）。
    // - 送信元が同じ場合: 履歴へ追加し、送信後に編集されていなければ入力欄・タグ・添付・下書きをクリアする。
    let committed = false;
    const commitAccepted = () => {
      if (committed) return;
      committed = true;
      const recordSlashHistory = () => {
        if (isShellMode || !text.trimStart().startsWith('/')) return;
        const target = inputHistoryTargetRef.current;
        if (
          !target ||
          target.targetKey !== submissionIdentity.inputHistoryTargetKey ||
          target.workspaceCwd !== submissionIdentity.inputHistoryWorkspaceCwd
        )
          return;
        const recordInputHistory =
          workspaceRef.current?.actions?.recordInputHistory;
        if (typeof recordInputHistory !== 'function') return;
        void recordInputHistory({
          kind: 'prompt',
          entry: text,
          workspaceId: target.workspaceId,
        }).catch(() => {});
      };
      const currentIdentity = composerIdentityRef.current;
      const sourceChanged =
        !composerMountedRef.current ||
        viewRef.current !== view ||
        currentIdentity.draftStorageKey !== draftAssignment.storageKey ||
        currentIdentity.promptHistoryStorageKey !==
          submissionIdentity.promptHistoryStorageKey;
      if (sourceChanged) {
        if (isShellMode) {
          shellHistoryActionsRef.current.push(text);
        } else if (
          currentIdentity.promptHistoryStorageKey ===
          submissionIdentity.promptHistoryStorageKey
        ) {
          historyActionsRef.current.push(text);
        } else {
          pushInputHistoryEntry(
            submissionIdentity.promptHistoryStorageKey,
            text,
            submissionIdentity.promptHistoryFallbackStorageKey,
          );
        }
        const key = draftAssignment.storageKey;
        if (
          key &&
          (loadComposerDraft(key) ?? '') === draftTextAtSubmit &&
          composerDraftEdits.get(key) === draftAssignment.editsAtSubmit
        ) {
          clearComposerDraftIfMatches(key, draftTextAtSubmit);
          forgetDraftAttachments(key);
        }
        recordSlashHistory();
        return;
      }
      onDismissFollowupRef.current?.();
      if (isShellMode) {
        shellHistoryActionsRef.current.push(text);
        shellHistoryActionsRef.current.reset();
      } else {
        historyActionsRef.current.push(text);
        historyActionsRef.current.reset();
        recordSlashHistory();
      }
      historyDraftComposerTagsRef.current[isShellMode ? 'shell' : 'prompt'] =
        null;
      historyBrowseActiveRef.current = false;
      if (!isComposerUnchanged()) return;

      saveComposerDraft(submissionIdentity.draftStorageKey, '');
      if (draftAssignment.assignedSessionId)
        saveComposerDraft(currentIdentity.draftStorageKey, '');
      forgetDraftAttachments(submissionIdentity.draftStorageKey);
      if (draftAssignment.assignedSessionId)
        forgetDraftAttachments(currentIdentity.draftStorageKey);
      setSlashMenu(null);
      if (followupCompletion) {
        onAcceptFollowupRef.current?.('enter', { skipOnAccept: true });
      }
      onDismissFollowupRef.current?.();
      composerTagsRef.current = [];
      setComposerTags([]);
      pastedImagesRef.current = [];
      pastedFilesRef.current = [];
      restoredInputAnnotationsRef.current = [];
      setPastedImages([]);
      setPastedFiles([]);
      if (view) {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: '' },
          effects: clearInlineTagsEffect.of(),
        });
      } else {
        setMobileText('');
        mobileSelectionRef.current = [0, 0];
        pendingMobileCaretRef.current = null;
      }
    };
    // 【補足】ホストへ送信を依頼する。false が返れば拒否（入力を保持）。それ以外なら即確定する。
    // ホストが非同期に受理したい場合は commitAccepted を保持して後で呼ぶこともできる【推測】。
    const accepted = onSubmitRef.current(
      promptText,
      images.length > 0 ? [...images] : undefined,
      files.length > 0 ? [...files] : undefined,
      commitAccepted,
      {
        ...(inputAnnotations.length > 0 ? { inputAnnotations } : {}),
        isCurrentDraft,
        retainDraftDuringSessionCreation,
      },
    );
    if (accepted === false) return true;
    commitAccepted();
    return true;
  };
  submitTextRef.current = submitComposerText;

  // ---- Create CodeMirror EditorView ----
  // ---- CodeMirror の EditorView を生成する ----
  // 【補足】デスクトップ用エディタの生成 effect。主な処理:
  // 1. 補完ツールチップ用のポータル要素を作り、コンテナの CSS 変数とテーマクラスを写す
  //    （MutationObserver でクラス・style の変化を監視して追従）。
  // 2. キーマップ（Backspace/Delete でのタグ・添付削除、Enter で送信、Shift-Enter/Ctrl-j で改行など）を定義。
  // 3. EditorState と EditorView を生成し、クリーンアップで破棄する。
  useEffect(() => {
    if (!containerRef.current) return;

    const tooltipParent = portalRoot ?? document.body;
    ensureTooltipStyles(getTooltipStyleRoot(tooltipParent));
    const tooltipPortal = document.createElement('div');
    tooltipPortalRef.current = tooltipPortal;
    tooltipPortal.setAttribute('data-web-shell-tooltip-portal', '');
    tooltipPortal.style.position = 'fixed';
    tooltipPortal.style.inset = '0';
    tooltipPortal.style.zIndex = 'var(--web-shell-tooltip-z-index)';
    tooltipPortal.style.pointerEvents = 'none';
    const THEME_RE = /\b\S*theme(?:Dark|Light)\S*/gi;
    const syncTheme = () => {
      let el: Element | null = containerRef.current;
      let themeClass: string | null = null;
      if (containerRef.current) {
        const computedStyle = getComputedStyle(containerRef.current);
        for (let i = 0; i < computedStyle.length; i += 1) {
          const name = computedStyle[i];
          if (name.startsWith('--')) {
            tooltipPortal.style.setProperty(
              name,
              computedStyle.getPropertyValue(name),
            );
          }
        }
        if (
          !computedStyle.getPropertyValue('--web-shell-tooltip-z-index').trim()
        ) {
          tooltipPortal.style.setProperty(
            '--web-shell-tooltip-z-index',
            '1000',
          );
        }
      }
      while (el) {
        const match = el.className?.match?.(THEME_RE);
        if (match) {
          themeClass = match[0];
          break;
        }
        el = el.parentElement;
      }
      if (themeClass) {
        tooltipPortal.className = themeClass;
      }
    };
    syncTheme();
    tooltipParent.appendChild(tooltipPortal);

    const observer = new MutationObserver(syncTheme);
    let el: Element | null = containerRef.current;
    while (el) {
      observer.observe(el, {
        attributes: true,
        attributeFilter: ['class', 'style'],
      });
      if (el.className?.match?.(THEME_RE)) break;
      el = el.parentElement;
    }

    const submitText = (
      view: EditorView,
      textOverride?: string,
      tagsOverride?: readonly WebShellComposerTag[],
      suppressFollowupCompletion = false,
    ) =>
      submitTextRef.current(
        view,
        textOverride,
        tagsOverride,
        suppressFollowupCompletion,
      );

    const insertNewline = (view: EditorView) => {
      view.dispatch(view.state.replaceSelection('\n'));
      return true;
    };

    // 【補足】フォローアップ提案を入力欄に取り込む（送信はしない）。Tab / → キーから呼ばれる。
    const acceptFollowupIntoEditor = (
      view: EditorView,
      method: 'tab' | 'right',
    ): boolean => {
      const followup = followupStateRef.current;
      const suggestion = followup?.suggestion;
      const completion = getFollowupCompletion(
        view.state.doc.toString(),
        suggestion,
      );
      if (!followup?.isVisible || !completion) {
        return false;
      }
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: completion },
        selection: { anchor: completion.length },
        scrollIntoView: true,
      });
      view.focus();
      onAcceptFollowupRef.current?.(method, { skipOnAccept: true });
      return true;
    };

    // 【補足】attachmentKeyRepeat: キー長押しの自動リピートで添付やタグを連続削除しないためのフラグ
    // （下の EditorState.create 内の domEventHandlers.keydown で event.repeat から設定される）。
    // removeLastAttachment: 入力が空のとき、最後の添付（ファイル優先、次に画像）を 1 つ削除する。
    let attachmentKeyRepeat = false;
    const removeLastAttachment = (view: EditorView): boolean => {
      if (imageIngestionLaneRef.current.pendingBatches > 0) return false;
      if (view.state.doc.length > 0) return false;
      if (pastedFilesRef.current.length > 0) {
        const next = pastedFilesRef.current.slice(0, -1);
        pastedFilesRef.current = next;
        setPastedFiles(next);
        syncDraftAttachments(draftIdentityRef.current.storageKey);
        return true;
      }
      if (pastedImagesRef.current.length > 0) {
        const next = pastedImagesRef.current.slice(0, -1);
        pastedImagesRef.current = next;
        setPastedImages(next);
        syncDraftAttachments(draftIdentityRef.current.storageKey);
        return true;
      }
      return false;
    };

    // 【補足】送信関連のキーマップ。run が true を返すとキーを消費し、false なら次のハンドラ
    // （CodeMirror の既定動作など）に任せる。
    // - Backspace/Delete: カーソルが先頭で選択が空なら、上部タグ（無ければ添付）を削除する。
    // - Enter: @ メニュー確定 → スラッシュメニュー確定 → サブコマンドを持つコマンドなら空白を足して
    //   サブコマンド候補へ → それ以外は送信（prepareSubmit があれば非同期に確定処理してから送信）。
    const submitKeymap = keymap.of([
      {
        key: 'Backspace',
        run: (view) => {
          if (attachmentKeyRepeat) return false;
          const selection = view.state.selection.main;
          if (!selection.empty || selection.from !== 0) return false;
          let hasInlineTagAtStart = false;
          view.state.field(inlineComposerTagField).between(0, 1, (from) => {
            if (from === 0) hasInlineTagAtStart = true;
          });
          if (hasInlineTagAtStart) return false;
          let removableIndex = -1;
          for (let i = composerTagsRef.current.length - 1; i >= 0; i -= 1) {
            if (composerTagsRef.current[i]?.removable !== false) {
              removableIndex = i;
              break;
            }
          }
          if (removableIndex < 0) return removeLastAttachment(view);
          setComposerTags((current) =>
            current.filter((_, index) => index !== removableIndex),
          );
          return true;
        },
      },
      {
        key: 'Delete',
        run: (view) => {
          if (attachmentKeyRepeat) return false;
          const selection = view.state.selection.main;
          if (!selection.empty || selection.from !== 0) return false;
          let hasInlineTagAtStart = false;
          view.state.field(inlineComposerTagField).between(0, 1, (from) => {
            if (from === 0) hasInlineTagAtStart = true;
          });
          if (hasInlineTagAtStart) return false;
          const removableIndex = composerTagsRef.current.findIndex(
            (tag) => tag.removable !== false,
          );
          if (removableIndex < 0) return removeLastAttachment(view);
          setComposerTags((current) =>
            current.filter((_, index) => index !== removableIndex),
          );
          return true;
        },
      },
      {
        key: 'Enter',
        run: (view) => {
          if (atMenu.accept()) {
            return true;
          }
          if (slashMenuRef.current && acceptSlashCompletion(undefined, true)) {
            return true;
          }
          if (completionStatus(view.state) === 'active') return false;
          const text = view.state.doc.toString();
          const subcommandResult = getSlashCommandCompletionResult(
            `${text} `,
            text.length + 1,
            commandsRef.current,
            skillsRef.current,
            languageRef.current,
            (key) => tRef.current(key),
            slashCommandCategoryOrderRef.current ??
              DEFAULT_COMMAND_CATEGORY_ORDER,
          );
          if (
            /^\/[^\s/]+$/.test(text) &&
            subcommandResult?.kind === 'subcommand'
          ) {
            view.dispatch({
              changes: { from: text.length, insert: ' ' },
              selection: { anchor: text.length + 1 },
            });
            return true;
          }
          const submitDraft = (target: EditorView) => {
            if (submitPreparingRef.current || submitGuardsBlock()) return true;
            const followupCompletion = hasInlineComposerTags(target)
              ? null
              : getFollowupCompletionForSubmit(target.state.doc.toString());
            if (followupCompletion) {
              onAcceptFollowupRef.current?.('enter', { skipOnAccept: true });
              return submitText(target, followupCompletion);
            }
            return submitText(target);
          };
          if (!prepareSubmitRef.current) return submitDraft(view);
          // Refuse before arming the finalizer: a submit the guards would
          // reject must leave a live capture recording, as it did before
          // finalization existed.
          // 確定処理を起動する前に拒否する。ガードで拒否される送信は、確定処理が導入される前と同じく、
          // 進行中のキャプチャ（音声録音など）を録音中のまま残さなければならない。
          if (submitGuardsBlock()) return true;
          const identity = composerIdentityRef.current;
          // CodeMirror commands are synchronous; the finalization runs in the
          // background and the key is consumed so no newline is inserted.
          // CodeMirror のコマンドは同期的なので、確定処理はバックグラウンドで実行し、
          // キーは消費して改行が挿入されないようにする。
          // 【補足】async の即時実行関数（IIFE）を void で呼び、結果の Promise を待たない。
          void (async () => {
            if (!(await prepareForSubmit())) return;
            const currentView = viewRef.current;
            if (
              !composerMountedRef.current ||
              !currentView ||
              !submitIdentityMatches(identity)
            ) {
              return;
            }
            // Finalization may have inserted text (e.g. a voice transcript),
            // so the follow-up completion is recomputed from the new draft.
            // 確定処理がテキストを挿入している可能性がある（例: 音声の書き起こし）ので、
            // フォローアップ提案の補完は新しい下書きから計算し直す。
            submitDraft(currentView);
          })();
          return true;
        },
      },
      {
        key: 'Shift-Enter',
        run: insertNewline,
      },
      {
        key: 'Ctrl-j',
        run: insertNewline,
      },
      {
        key: 'Mod-Enter',
        run: insertNewline,
      },
      {
        key: 'Alt-Enter',
        run: insertNewline,
      },
      {
        key: 'Escape',
        run: () => {
          if (closeAtMenuIfOpen()) {
            return true;
          }
          if (slashMenuRef.current?.items.length) {
            closeSlashMenu();
            return true;
          }
          if (shellModeRef.current) {
            setShellMode(false);
            return true;
          }
          // Don't clear the queue on Escape — let it fall through to the
          // window handler, where Escape cancels the in-flight turn (queued
          // prompts are preserved and drain once it settles).
          // Escape でキューは消さない。window のハンドラへ素通りさせ、そこで Escape が実行中のターンを
          // キャンセルする（キューに積まれたプロンプトは保持され、ターンが落ち着いたら順に送られる）。
          return false;
        },
      },
      // 【補足】Ctrl-o / Ctrl-l / Ctrl-y は何もせず消費する（エディタ既定動作やブラウザ動作を抑止。
      // 【推測】これらは外側のグローバルショートカットとして使われる）。
      {
        key: 'Ctrl-o',
        run: () => true,
      },
      {
        key: 'Ctrl-l',
        run: () => true,
      },
      {
        key: 'Ctrl-y',
        run: () => true,
      },
      {
        key: 'ArrowUp',
        run: (view) => {
          const canRecallHistory =
            shellModeRef.current || arrowKeyHistoryEnabledRef.current;
          const history = shellModeRef.current
            ? shellHistoryActionsRef.current
            : historyActionsRef.current;
          const isBrowsingHistory =
            canRecallHistory && historyBrowseActiveRef.current;
          // Not browsing history → arrows drive the slash menu / native
          // completion. While browsing → arrows keep walking history and any
          // auto-opened menu is closed. (Gate uses historyBrowseActiveRef, not
          // the sticky history.isNavigating — see its declaration.)
          // 履歴閲覧中でない → 矢印キーはスラッシュメニュー/ネイティブ補完を操作する。閲覧中 → 矢印キーは
          // 履歴をたどり続け、自動で開いたメニューは閉じる。（判定には、立ったままになる history.isNavigating
          // ではなく historyBrowseActiveRef を使う。宣言箇所を参照。）
          // 【補足】この後の処理順: 複数行入力なら行移動優先 → シェルモードならシェル履歴 →
          // キュー済みメッセージがあれば取り出して編集 → プロンプト履歴を 1 つ遡る。
          if (!isBrowsingHistory) {
            if (atMenu.moveSelection('up')) return true;
            // An open slash menu owns the arrows even with zero items, so
            // they never reach history recall behind the visible popover.
            // 開いているスラッシュメニューは候補が 0 件でも矢印キーを占有し、表示中のポップオーバーの
            // 裏で履歴の呼び戻しが起きないようにする。
            if (slashMenuRef.current) {
              moveSlashCompletionSelection('up');
              return true;
            }
            if (completionStatus(view.state) === 'active') {
              return moveCompletionSelection(false)(view);
            }
          } else {
            closeCompletion(view);
            closeSlashMenu();
            closeAtMenu();
          }
          const multilineBoundary = handleMultilineHistoryBoundary(
            view,
            'up',
            isBrowsingHistory && history.isNavigating(),
          );
          if (multilineBoundary === 'handled') return true;
          if (multilineBoundary === 'editor') return false;
          if (shellModeRef.current) {
            const current = view.state.doc.toString();
            if (!isBrowsingHistory) saveCurrentDraftRef.current();
            const prev = history.navigateUp(current);
            if (prev === null) return true;
            if (!isBrowsingHistory) restoreDeferredDraftReferences();
            rememberHistoryDraftTags();
            historyBrowseActiveRef.current = true;
            restoreHistoryEntry(view, prev);
            return true;
          }
          if (queuedMessagesRef.current.length > 0) {
            if (onPopQueuedMessagesRef.current?.()) {
              return true;
            }
          }
          if (!canRecallHistory) return false;
          const current = view.state.doc.toString();
          if (!isBrowsingHistory) {
            saveCurrentDraftRef.current();
            void syncRemoteHistoryRef.current(
              shellModeRef.current ? 'shell' : 'prompt',
            );
          }
          const prev = history.navigateUp(current);
          if (prev === null) return false;
          if (!isBrowsingHistory) restoreDeferredDraftReferences();
          rememberHistoryDraftTags();
          historyBrowseActiveRef.current = true;
          restoreHistoryEntry(view, prev);
          return true;
        },
      },
      {
        key: 'ArrowDown',
        run: (view) => {
          const canRecallHistory =
            shellModeRef.current || arrowKeyHistoryEnabledRef.current;
          const history = shellModeRef.current
            ? shellHistoryActionsRef.current
            : historyActionsRef.current;
          const isBrowsingHistory =
            canRecallHistory && historyBrowseActiveRef.current;
          // Symmetric with ArrowUp: history navigation wins while browsing;
          // the slash menu and native completion only capture arrows once the
          // user is no longer paging through history.
          // ArrowUp と対称: 閲覧中は履歴の移動が優先され、スラッシュメニューとネイティブ補完が矢印キーを
          // 受け取るのは、ユーザーが履歴をたどるのをやめてからだけ。
          // 【補足】履歴の末尾を越えて下書きに戻ったときは、退避しておいた上部タグを復元する。
          // 履歴閲覧中でなく下に何も無ければ、フッターへフォーカスを移す（onFocusFooter）。
          if (!isBrowsingHistory) {
            if (atMenu.moveSelection('down')) return true;
            // Symmetric with ArrowUp: an open slash menu owns the key even
            // when it has no items to move through.
            // ArrowUp と対称: 開いているスラッシュメニューは、移動できる候補が無くてもキーを占有する。
            if (slashMenuRef.current) {
              moveSlashCompletionSelection('down');
              return true;
            }
            if (completionStatus(view.state) === 'active') {
              return moveCompletionSelection(true)(view);
            }
          } else {
            closeCompletion(view);
            closeSlashMenu();
            closeAtMenu();
          }
          const multilineBoundary = handleMultilineHistoryBoundary(
            view,
            'down',
            isBrowsingHistory && history.isNavigating(),
          );
          if (multilineBoundary === 'handled') return true;
          if (multilineBoundary === 'editor') return false;
          if (shellModeRef.current) {
            const next = history.navigateDown();
            if (next === null) return true;
            const returningToShellDraft = !history.isNavigating();
            historyBrowseActiveRef.current = !returningToShellDraft;
            restoreHistoryEntry(view, next);
            if (returningToShellDraft) {
              restoreHistoryDraftTags();
            }
            return true;
          }
          const next = canRecallHistory ? history.navigateDown() : null;
          if (next === null) {
            if (isBrowsingHistory) return true;
            return onFocusFooterRef.current?.() ?? false;
          }
          const returningToPromptDraft = !history.isNavigating();
          historyBrowseActiveRef.current = !returningToPromptDraft;
          restoreHistoryEntry(view, next);
          if (returningToPromptDraft) {
            restoreHistoryDraftTags();
          }
          return true;
        },
      },
      {
        key: 'Ctrl-r',
        run: () => {
          openHistorySearchRef.current();
          return true;
        },
      },
      // 【補足】Tab の優先順位: @ メニュー確定 → フォローアップ提案の取り込み → スラッシュメニュー確定 →
      // CodeMirror 補完の確定 → 暗黙の補完（コマンド名の一意な補完）→ 先頭の "/" 抜けの補完 →
      // （設定されていれば）モード切り替え。
      {
        key: 'Tab',
        run: (view) => {
          if (atMenu.accept()) {
            return true;
          }
          if (acceptFollowupIntoEditor(view, 'tab')) {
            return true;
          }
          const slashMenu = slashMenuRef.current;
          if (slashMenu) {
            if (acceptSlashCompletion()) return true;
            // An open-but-empty menu still owns Tab so the key cannot fall
            // through to the cycle-mode fallback beneath the popover.
            // 開いているが空のメニューでも Tab を占有し、ポップオーバーの裏でモード切り替えの
            // フォールバックへキーが落ちないようにする。
            if (slashMenu.items.length === 0) return true;
            if (!cycleModeOnTabRef.current) return false;
          }
          if (completionStatus(view.state) === 'active') {
            if (acceptCompletion(view)) return true;
            if (!cycleModeOnTabRef.current) return false;
          }
          const text = view.state.doc.toString();
          const implicitResult = getImplicitTabCompletion(
            text,
            commandsRef.current,
            languageRef.current,
          );
          if (implicitResult) {
            view.dispatch({
              changes: {
                from: 0,
                to: view.state.doc.length,
                insert: implicitResult,
              },
              selection: { anchor: implicitResult.length },
            });
            return true;
          }
          const missingSlash = getMissingSlashPrefixCompletion(
            text,
            commandsRef.current,
          );
          if (missingSlash) {
            view.dispatch({
              changes: {
                from: 0,
                to: view.state.doc.length,
                insert: missingSlash,
              },
              selection: { anchor: missingSlash.length },
            });
            return true;
          }
          if (cycleModeOnTabRef.current) {
            onCycleModeRef.current?.();
          }
          return true;
        },
      },
      {
        key: 'ArrowRight',
        run: (view) => {
          if (
            completionStatus(view.state) !== 'active' &&
            acceptFollowupIntoEditor(view, 'right')
          ) {
            return true;
          }
          return false;
        },
      },
      {
        key: 'Shift-Tab',
        run: () => {
          onCycleModeRef.current?.();
          return true;
        },
      },
    ]);

    // 【補足】doc.toString() は文書全体を連結するので、同じ doc オブジェクトなら結果をキャッシュして再利用する。
    let cachedDoc: EditorState['doc'] | null = null;
    let cachedDocText = '';
    const getDocText = (state: EditorState) => {
      if (cachedDoc !== state.doc) {
        cachedDoc = state.doc;
        cachedDocText = state.doc.toString();
      }
      return cachedDocText;
    };

    const composerUpdateListener = EditorView.updateListener.of((update) => {
      // A genuine edit (typing/deleting/pasting) ends history-browse mode, so
      // arrows go back to driving any open menu. Programmatic history recall
      // dispatches carry no user event, so they do not clear the flag.
      // 本当の編集（入力・削除・貼り付け）で履歴閲覧モードを終了し、矢印キーが開いているメニューの操作に戻る。
      // プログラムによる履歴の呼び戻しの dispatch にはユーザーイベントが付かないので、フラグはクリアされない。
      const userEdited = update.transactions.some(
        (tr) => tr.isUserEvent('input') || tr.isUserEvent('delete'),
      );
      if (userEdited) {
        historyBrowseActiveRef.current = false;
      }
      if (update.docChanged || update.selectionSet) {
        refreshSlashMenuForView(update.view);
        // Match slash command behavior: history-recalled text like "@foo"
        // should stay as plain recalled input until the user edits it.
        // スラッシュコマンドと同じ挙動にする: 履歴から呼び戻した "@foo" のようなテキストは、ユーザーが
        // 編集するまで単なる呼び戻し入力のまま（@ メニューを開かない）にする。
        if (historyBrowseActiveRef.current) {
          closeAtMenu();
        } else {
          if (refreshAtMenuForView(update.view)) {
            closeSlashMenu();
          }
        }
      }
    });

    // 【補足】自動挿入したトリガー文字列（autoTriggerRef）の後始末。ユーザーが編集してトリガーが崩れたら
    // 追跡をやめ、補完ポップアップが閉じた時点でトリガーがそのまま末尾に残っていれば削除する
    // （setTimeout 0 で、現在の更新サイクルの外で dispatch する）。
    let prevCompletionActive = false;
    const triggerCleanupListener = EditorView.updateListener.of((update) => {
      const trigger = autoTriggerRef.current;
      const nowActive = completionStatus(update.state) === 'active';
      if (trigger) {
        const doc = update.state.doc;
        const intact =
          doc.length === trigger.from + trigger.text.length &&
          doc.sliceString(trigger.from) === trigger.text;
        if (!intact) {
          autoTriggerRef.current = null;
        } else if (prevCompletionActive && !nowActive) {
          autoTriggerRef.current = null;
          const { view } = update;
          const { from } = trigger;
          window.setTimeout(() => {
            if (viewRef.current !== view) return;
            const d = view.state.doc;
            if (
              d.length === from + trigger.text.length &&
              d.sliceString(from) === trigger.text
            ) {
              view.dispatch({
                changes: {
                  from,
                  to: from + trigger.text.length,
                  insert: '',
                },
              });
            }
          }, 0);
        }
      }
      prevCompletionActive = nowActive;
      if (!nowActive) {
        clearCompletionHoverInfo(tooltipPortal);
      }
    });

    const initialReferenceDraft = loadComposerDraftData(
      draftIdentityRef.current.storageKey,
    );
    const initialDraft = initialReferenceDraft?.text ?? '';
    // 【補足】エディタの初期状態と拡張機能の組み立て。Prec.highest は優先度を最高にし、既定のキーマップ
    // （defaultKeymap 等）より先に submitKeymap が処理されるようにする。autocompletion の override: [] は
    // CodeMirror 標準の補完ソースを使わず、補完候補はスラッシュ/@ メニュー側で独自に出すことを意味する【推測】。
    const state = EditorState.create({
      doc: initialDraft,
      selection: { anchor: initialDraft.length },
      extensions: [
        Prec.highest(
          EditorView.domEventHandlers({
            keydown(event) {
              attachmentKeyRepeat = event.repeat;
              return false;
            },
          }),
        ),
        Prec.highest(submitKeymap),
        minimalSetup,
        history(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        autocompletion({
          override: [],
          activateOnTyping: true,
          icons: false,
          optionClass: (completion) => {
            const classes: string[] = [];
            if (completion.type === 'file') classes.push('cm-file-completion');
            if (hasCommandHoverInfo(completion)) {
              classes.push('cm-command-info-completion');
            }
            return classes.join(' ');
          },
          addToOptions: [
            {
              render: renderCompletionHoverInfo,
              position: 90,
            },
          ],
          maxRenderedOptions: 300,
          aboveCursor: true,
          positionInfo: (_view, list, option, info, space) => {
            const infoHeight = info.bottom - info.top;
            const spaceBelow = space.bottom - list.bottom;
            const placeBelow =
              spaceBelow >= infoHeight || spaceBelow > list.top;
            const side = placeBelow ? 'top' : 'bottom';
            const offset = placeBelow
              ? option.bottom - list.top
              : list.bottom - option.top;
            return {
              style: `${side}: ${offset}px`,
              class: 'cm-completionInfo-right-narrow',
            };
          },
          activateOnCompletion: (completion) =>
            typeof completion.apply === 'string' &&
            completion.apply.endsWith(' '),
        }),
        tooltips({ parent: tooltipPortal }),
        placeholderCompartment.of(placeholder('')),
        followupGhostCompartment.of(createFollowupGhostExtension(null)),
        EditorView.lineWrapping,
        editableCompartment.of(EditorView.editable.of(true)),
        inputHighlight(
          () => commandsRef.current,
          () => languageRef.current,
          () => skillsRef.current ?? [],
        ),
        inputHighlightTheme,
        inlineComposerTagField,
        composerUpdateListener,
        triggerCleanupListener,
        // Update hasContent state when document changes
        // 文書が変わったら hasContent の状態を更新する
        // 【補足】このリスナーは他にも、インラインタグ有無の追跡、編集回数の記録、遅延中カスタム参照の
        // 位置追従（ChangeDesc の合成 composeDesc）、入力注釈の位置追従、下書き保存の予約、親への通知を行う。
        EditorView.updateListener.of((update) => {
          const inlineTagsChanged =
            update.docChanged ||
            update.transactions.some((transaction) =>
              transaction.effects.some(
                (effect) =>
                  effect.is(addInlineTagEffect) ||
                  effect.is(removeInlineTagEffect) ||
                  effect.is(clearInlineTagsEffect),
              ),
            );
          if (inlineTagsChanged) {
            const nextHasInlineTags = hasInlineComposerTags(update.view);
            if (hasInlineTagsRef.current !== nextHasInlineTags) {
              hasInlineTagsRef.current = nextHasInlineTags;
              setHasInlineTags(nextHasInlineTags);
            }
          }
          if (update.docChanged) {
            if (!applyingSharedDraftRef.current) {
              markComposerDraftEdited(draftIdentityRef.current.storageKey);
              const draft = sharedDraftRef.current?.session.content;
              const pending = draft?.pendingCustomReferences;
              if (pending && !historyBrowseActiveRef.current) {
                if (update.state.doc.length === 0) {
                  draft.pendingCustomReferences = undefined;
                } else {
                  const change = update.changes.desc;
                  pending.changes =
                    pending.changes?.composeDesc(change) ?? change;
                }
              }
            }
            const text = getDocText(update.state);
            if (skipNextRestoredAnnotationMappingRef.current) {
              skipNextRestoredAnnotationMappingRef.current = false;
            } else if (restoredInputAnnotationsRef.current.length > 0) {
              restoredInputAnnotationsRef.current =
                restoredInputAnnotationsRef.current.flatMap((annotation) => {
                  const start = update.changes.mapPos(annotation.start, 1);
                  const end = update.changes.mapPos(annotation.end, -1);
                  if (text.slice(start, end) !== annotation.text) return [];
                  return [{ ...annotation, start, end }];
                });
            }
            if (draftIdentityRef.current.storageKey === undefined) {
              unscopedDraftEditedRef.current = true;
            }
            if (
              !applyingSharedDraftRef.current &&
              !historyBrowseActiveRef.current &&
              !searchModeRef.current
            ) {
              scheduleDraftSaveRef.current();
            }
            onInputTextChangeRef.current?.(text);
            const followup = followupStateRef.current;
            const followupCompletion = getFollowupCompletion(
              text,
              followup?.isVisible ? followup.suggestion : null,
            );
            updateHasContent(
              text.trim().length > 0 ||
                !!followupCompletion ||
                composerTagsRef.current.length > 0 ||
                pastedImagesRef.current.length > 0 ||
                pastedFilesRef.current.length > 0,
            );
          }
          if (inlineTagsChanged) publishDraftContentRef.current();
        }),
        // 【補足】空の入力欄で "!" を打つとシェルモードへ切り替え、"?" を打つとショートカット一覧を
        // 切り替える（文字自体は挿入しない）。補完ポップアップ表示中は通常入力として扱う。
        EditorView.inputHandler.of((view, from, to, insert) => {
          if (
            insert === '!' &&
            shellModeEnabledRef.current &&
            view.state.doc.toString() === '' &&
            completionStatus(view.state) !== 'active'
          ) {
            toggleShellMode();
            return true;
          }
          if (
            insert === '?' &&
            onToggleShortcutsRef.current &&
            view.state.doc.toString() === '' &&
            completionStatus(view.state) !== 'active'
          ) {
            onToggleShortcutsRef.current?.();
            return true;
          }
          return false;
        }),
        // 【補足】フォーカスが外れたらスラッシュメニューを閉じる。@ メニューは、フォーカス先が @ パネル内
        // でなければ次のタスク（setTimeout 0）で閉じる（パネル操作中に閉じてしまわないため）。
        EditorView.domEventHandlers({
          blur(event) {
            closeSlashMenu();
            if (
              event.relatedTarget instanceof Element &&
              event.relatedTarget.closest('[data-at-mention-panel="true"]')
            ) {
              return false;
            }
            window.setTimeout(() => {
              const currentView = viewRef.current;
              if (currentView?.hasFocus) return;
              if (
                document.activeElement instanceof Element &&
                document.activeElement.closest('[data-at-mention-panel="true"]')
              ) {
                return;
              }
              closeAtMenu();
            }, 0);
            return false;
          },
        }),
        EditorView.theme(editorTheme),
      ],
    });

    const view = new EditorView({
      state,
      parent: containerRef.current,
    });

    viewRef.current = view;
    const restoredReferences = referenceEffects(initialReferenceDraft);
    if (restoredReferences.length)
      view.dispatch({ effects: restoredReferences });
    const handleDraftBlur = () => saveCurrentDraftRef.current();
    view.dom.addEventListener('blur', handleDraftBlur, true);
    // Programmatic (non-gesture) focus is suppressed on touch devices even
    // when CodeMirror is forced via ?composer=codemirror: on iOS it claims
    // document.activeElement without opening the keyboard, and later taps may
    // then never fire the focus event that would (#5958).
    // タッチ端末では、?composer=codemirror で CodeMirror を強制した場合でも、プログラムによる
    // （ジェスチャーを伴わない）フォーカスを抑止する。iOS ではキーボードを開かないまま
    // document.activeElement を奪い、その後のタップでキーボードを開くはずの focus イベントが
    // 発火しなくなることがあるため（#5958）。
    if (!isCoarsePointerDevice()) {
      view.focus();
    }

    // Initial check
    // 初期状態のチェック
    const initialTextValue = view.state.doc.toString();
    const initialText = initialTextValue.trim();
    if (initialTextValue) {
      onInputTextChangeRef.current?.(initialTextValue);
    }
    updateHasContent(
      initialText.length > 0 ||
        composerTagsRef.current.length > 0 ||
        pastedImagesRef.current.length > 0 ||
        pastedFilesRef.current.length > 0,
    );

    return () => {
      view.dom.removeEventListener('blur', handleDraftBlur, true);
      saveCurrentDraftRef.current();
      view.dispatch({ effects: clearInlineTagsEffect.of() });
      view.destroy();
      viewRef.current = null;
      observer.disconnect();
      tooltipPortal.remove();
      tooltipPortalRef.current = null;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // 【補足】セッションまたはワークスペースが切り替わったときの下書き移行処理。
  // ケース A: 新規タスクとして送信 → セッションが割り当てられた（assignment 一致）場合は、
  //   現在の下書きと添付をそのまま新セッションのキーへ移し、旧キーの下書きを消す。
  // ケース B: それ以外の切り替えでは、
  //   1. 履歴・検索・入力注釈の状態をリセットする。
  //   2. 旧キーへ現在の下書きを保存する（履歴閲覧・検索中を除く）。
  //   3. 新キーの下書きを読み込んで表示する。ただし「キー未確定 → ワークスペース確定」の場合
  //      （resolvingUnscopedDraft）は、メモリ上で編集済みの下書きを新キーへ引き継ぐ。
  useEffect(() => {
    const previousDraftIdentity = draftIdentityRef.current;
    const view = viewRef.current;
    const sessionChanged = previousDraftIdentity.sessionId !== sessionId;
    const workspaceChanged =
      previousDraftIdentity.workspaceCwd !== storageScopeKey;
    const draftStorageChanged =
      previousDraftIdentity.storageKey !== composerDraftStorageKey;
    const wasBrowsingHistory = historyBrowseActiveRef.current;
    const wasSearchingHistory = searchModeRef.current;

    if (!sessionChanged && !workspaceChanged) return;
    const previousReferences = referenceDraft(view);
    if (draftStorageChanged) {
      cancelDeferredDraftReferences();
      sharedDraftRef.current?.unsubscribe();
      sharedDraftRef.current = null;
      activeDraftAttachmentRestoreRef.current = null;
      setDraftAttachmentsRestoring(false);
    }
    const previousAttachments: ComposerDraftAttachments = {
      images: pastedImagesRef.current,
      files: pastedFilesRef.current,
    };

    const assignment = draftSessionAssignmentRef.current;
    if (
      assignment &&
      previousDraftIdentity.sessionId === undefined &&
      sessionId !== undefined &&
      sessionId === assignment.assignedSessionId &&
      !workspaceChanged &&
      previousDraftIdentity.storageKey === assignment.storageKey
    ) {
      draftIdentityRef.current = {
        sessionId,
        workspaceCwd: storageScopeKey,
        storageKey: composerDraftStorageKey,
      };
      saveComposerDraft(
        composerDraftStorageKey,
        view ? view.state.doc.toString() : mobileTextRef.current,
        previousReferences,
      );
      // The draft just materialized into a session: move its attachments with
      // the text and drop the draft-scoped record.
      // 下書きがたった今セッションとして実体化した。添付もテキストと一緒に移し、下書き単位の記録は削除する。
      restoreDraftAttachments(composerDraftStorageKey);
      if (composerDraftStorageKey)
        enqueueDraftAttachments(composerDraftStorageKey, previousAttachments);
      if (assignment.storageKey !== composerDraftStorageKey) {
        saveComposerDraft(assignment.storageKey, '');
        forgetDraftAttachments(assignment.storageKey);
      }
      if (assignment.canMigrate()) {
        assignment.storageKey = composerDraftStorageKey;
        assignment.editsAtSubmit = composerDraftStorageKey
          ? composerDraftEdits.get(composerDraftStorageKey)
          : undefined;
      }
      return;
    }

    if (draftStorageChanged) resetImageIngestion();
    restoredInputAnnotationsRef.current = [];
    historyActionsRef.current.reset();
    shellHistoryActionsRef.current.reset();
    historyBrowseActiveRef.current = false;
    historyDraftComposerTagsRef.current = { prompt: null, shell: null };
    searchDraftRef.current = '';
    setSearchMode(false);
    setSearchQuery('');
    setSearchMatches([]);
    setSearchActiveIndex(0);

    const currentText = view
      ? view.state.doc.toString()
      : mobileTextRef.current;
    if (draftStorageChanged && !wasBrowsingHistory && !wasSearchingHistory) {
      saveComposerDraft(
        previousDraftIdentity.storageKey,
        currentText,
        previousReferences,
      );
    }
    if (draftStorageChanged) {
      draftIdentityRef.current = {
        sessionId,
        workspaceCwd: storageScopeKey,
        storageKey: composerDraftStorageKey,
      };
    } else {
      previousDraftIdentity.workspaceCwd = storageScopeKey;
    }

    if (!draftStorageChanged || (!view && !isTouchComposer)) return;

    const storedReferenceDraft = loadComposerDraftData(
      composerDraftStorageKey,
      isTouchComposer && persistFileReferencesRef.current,
    );
    const storedDraft = storedReferenceDraft?.text ?? null;
    const resolvingUnscopedDraft =
      !wasBrowsingHistory &&
      !wasSearchingHistory &&
      previousDraftIdentity.sessionId === undefined &&
      sessionId === undefined &&
      previousDraftIdentity.workspaceCwd === undefined &&
      previousDraftIdentity.storageKey === undefined &&
      storageScopeKey !== undefined;
    const adoptUnscopedInMemoryDraft =
      resolvingUnscopedDraft &&
      (unscopedDraftEditedRef.current || storedDraft === null);
    unscopedDraftEditedRef.current = false;
    const nextText = adoptUnscopedInMemoryDraft
      ? currentText
      : (storedDraft ?? '');
    if (adoptUnscopedInMemoryDraft) {
      saveComposerDraft(
        composerDraftStorageKey,
        currentText,
        referenceDraft(view),
      );
    }

    if (view && !adoptUnscopedInMemoryDraft && composerDraftStorageKey) {
      restoreDraftAttachments(
        composerDraftStorageKey,
        storedReferenceDraft ?? { text: '', inlineTags: [], tags: [] },
      );
    } else {
      const nextTags =
        persistFileReferencesRef.current && !adoptUnscopedInMemoryDraft
          ? (storedReferenceDraft?.tags ?? [])
          : [];
      setComposerTags(nextTags);
      if (view && !adoptUnscopedInMemoryDraft) {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: nextText },
          effects: clearInlineTagsEffect.of(),
          selection: { anchor: nextText.length },
        });
      } else if (!view) {
        setMobileText(nextText);
        if (!adoptUnscopedInMemoryDraft) {
          mobileSelectionRef.current = [nextText.length, nextText.length];
          pendingMobileCaretRef.current = null;
          setSlashMenu(null);
        }
      }
      restoreDraftAttachments(composerDraftStorageKey);
    }
    if (resolvingUnscopedDraft) {
      // Read first so in-memory additions merge with an attachment-only archive.
      // 先に読み込んでおくことで、メモリ上で追加した添付が、添付だけの保存データとマージされる。
      if (
        previousAttachments.images.length > 0 ||
        previousAttachments.files.length > 0
      ) {
        pastedImagesRef.current = previousAttachments.images;
        pastedFilesRef.current = previousAttachments.files;
        setPastedImages(previousAttachments.images);
        setPastedFiles(previousAttachments.files);
        syncDraftAttachments(composerDraftStorageKey, previousAttachments);
      }
    }
    if (composerDraftStorageKey === undefined) {
      unscopedDraftEditedRef.current = false;
    }
  }, [
    storageScopeKey,
    cancelDeferredDraftReferences,
    enqueueDraftAttachments,
    composerDraftStorageKey,
    isTouchComposer,
    resetImageIngestion,
    sessionId,
    setComposerTags,
    setMobileText,
    setSlashMenu,
    syncDraftAttachments,
    forgetDraftAttachments,
    restoreDraftAttachments,
  ]);

  // Connect before the host can restore attachments through its ready callback.
  // ホストが ready コールバック経由で添付を復元できるようになる前に、共有下書きへ接続しておく。
  // 【補足】useLayoutEffect は描画前・useEffect より先に実行されるため、この順序保証に使っている。
  useLayoutEffect(() => {
    restoreDraftAttachments(composerDraftStorageKey);
    return cancelDeferredDraftReferences;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const tooltipPortal = tooltipPortalRef.current;
    if (!tooltipPortal) return;
    const tooltipParent = portalRoot ?? document.body;
    ensureTooltipStyles(getTooltipStyleRoot(tooltipParent));
    tooltipParent.appendChild(tooltipPortal);
  }, [portalRoot]);

  // ---- Reactions to prop changes ----
  // ---- props の変化への反応 ----

  // 【補足】矢印キーでの履歴呼び出しが設定で無効化されたとき、履歴閲覧中なら閲覧を終えて元の下書きに戻す。
  useEffect(() => {
    const view = viewRef.current;
    if (
      arrowKeyHistoryEnabled ||
      shellMode ||
      searchMode ||
      !historyBrowseActiveRef.current ||
      (!view && !isTouchComposer)
    ) {
      return;
    }
    const draft = endNavigation();
    if (draft === null) return;
    historyBrowseActiveRef.current = false;
    if (view) {
      restorePromptHistoryEntry(view, draft);
    } else {
      setMobileText(draft);
    }
    restoreHistoryDraftTags();
  }, [
    arrowKeyHistoryEnabled,
    endNavigation,
    isTouchComposer,
    restoreHistoryDraftTags,
    restorePromptHistoryEntry,
    searchMode,
    setMobileText,
    shellMode,
  ]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: editableCompartment.reconfigure(
        EditorView.editable.of(!disabled),
      ),
    });
    if (!disabled && !isCoarsePointerDevice()) {
      view.focus();
    }
  }, [disabled]);

  // Computed in the render scope so the mobile textarea backend can share the
  // placeholder the CodeMirror path shows. Touch diverges on purpose: the
  // suggestion bar is the single surface for the suggestion there, so the
  // textarea keeps its ordinary placeholder instead of repeating the text.
  // 描画スコープで計算することで、モバイル textarea バックエンドも CodeMirror 経路と同じプレースホルダーを
  // 共有できる。タッチ端末では意図的に挙動を変えている: そこでは提案バーが提案を表示する唯一の場所なので、
  // textarea は提案文を繰り返さず通常のプレースホルダーのままにする。
  const followupSuggestion =
    !disabled && followupState?.isVisible && followupState.suggestion
      ? followupState.suggestion
      : null;
  const composerPlaceholder =
    (isTouchComposer ? null : followupSuggestion) ??
    (shellMode ? t('editor.shellPlaceholder') : placeholderText);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: [
        placeholderCompartment.reconfigure(placeholder(composerPlaceholder)),
        followupGhostCompartment.reconfigure(
          createFollowupGhostExtension(followupSuggestion),
        ),
      ],
    });
  }, [composerPlaceholder, followupSuggestion]);

  // 【補足】表示言語が変わったら、開いている補完を閉じて開き直し、候補の説明文を新しい言語で再表示する。
  useEffect(() => {
    const view = viewRef.current;
    if (!view || completionStatus(view.state) !== 'active') return;
    closeCompletion(view);
    window.setTimeout(() => {
      if (viewRef.current === view) {
        startCompletion(view);
      }
    }, 0);
  }, [language]);

  // 【補足】コマンド・スキル・カテゴリ順の内容を 1 本の文字列キーに畳み込む（区切りに制御文字
  // \u0000〜\u0002 を使い、通常の文字列と衝突しないようにする）。配列の参照が毎描画変わっても、
  // 内容が同じなら下の effect が再実行されないようにするための工夫。
  const slashMenuDataKey = [
    commands
      .map((command) =>
        [
          command.name,
          command.description ?? '',
          command.completionLabel ?? '',
          command.completionSection ?? '',
          command.source ?? '',
          command.displayCategory ?? '',
          command.argumentHint ?? '',
          command.subcommands?.join(',') ?? '',
          command.autoSubmit ? '1' : '0',
        ].join('\u0000'),
      )
      .join('\u0001'),
    skills
      .map((skill) =>
        [skill.name, skill.description, skill.argumentHint ?? ''].join(
          '\u0000',
        ),
      )
      .join('\u0001'),
    slashCommandCategoryOrder?.join('|') ?? '',
  ].join('\u0002');

  useEffect(() => {
    if (slashMenuRef.current) {
      if (isTouchComposer) {
        const text = mobileTextRef.current;
        const [start, end] = getMobileSelection(
          mobileTextareaRef.current,
          text,
        );
        refreshSlashMenuForMobile(text, start, end);
      } else {
        refreshSlashMenuForView(viewRef.current);
      }
    }
  }, [
    isTouchComposer,
    getMobileSelection,
    slashMenuDataKey,
    language,
    refreshSlashMenuForMobile,
    refreshSlashMenuForView,
    allowEmptySlashMenu,
  ]);

  useEffect(() => {
    if (disabled || shellMode) {
      closeSlashMenu();
    }
  }, [closeSlashMenu, disabled, shellMode]);

  useEffect(() => {
    if (dialogOpen) {
      closeSlashMenu();
      closeAtMenu();
      viewRef.current?.contentDOM.blur();
      return;
    }
    const view = viewRef.current;
    if (view && !isCoarsePointerDevice()) {
      view.focus();
    }
  }, [closeAtMenu, dialogOpen, closeSlashMenu]);

  // Global keydown handler for focus-stealing
  // フォーカスを奪うためのグローバルな keydown ハンドラ
  // 【補足】ページのどこでキーを打っても入力欄に入力できる（"type anywhere"）ようにする仕組み。
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (disabledRef.current || searchMode || dialogOpen) return;
      if (event.defaultPrevented) return;
      // Only capture keystrokes if the target is within the web-shell container
      // or if no specific element has focus (document.body is active). A
      // marked focus region (the managed page's non-interactive tabindex=-1
      // wrapper) parks focus without intent to interact, so it counts as
      // body focus too — otherwise clicking the pane silences "type anywhere".
      // キー入力を拾うのは、対象が web-shell のコンテナ内にある場合か、特定の要素にフォーカスが無い
      // （document.body がアクティブな）場合だけ。印の付いたフォーカス領域（managed ページの操作対象でない
      // tabindex=-1 のラッパー）は操作の意図なくフォーカスを置いているだけなので、これも body フォーカス
      // とみなす。そうしないとペインをクリックしただけで「どこでも入力」が効かなくなる。
      const target = event.target as Node;
      const isWithinContainer = containerRef.current?.contains(target);
      // The focused element must be read from the container's own root: in a
      // shadow-root mount `document.activeElement` and `event.target` both
      // retarget to the host, which would make a parked focus region look
      // unfocused and silence "type anywhere". The region must also wrap this
      // composer: two managed shells can share one shadow root, and their
      // parked wrappers are then siblings, so the attribute alone would let
      // one shell capture the keystrokes aimed at the other.
      // フォーカス中の要素はコンテナ自身のルートから読む必要がある。Shadow Root 内にマウントされている場合、
      // `document.activeElement` も `event.target` もホスト要素にリターゲットされるため、置かれたフォーカス
      // 領域がフォーカスされていないように見え、「どこでも入力」が効かなくなる。またその領域はこの
      // コンポーザーを包んでいなければならない。2 つの managed シェルが 1 つの Shadow Root を共有することがあり、
      // そのときラッパー同士は兄弟になるので、属性だけで判定すると一方のシェルが他方宛てのキー入力を奪ってしまう。
      const activeRegion = getShadowAwareActiveElement(containerRef.current);
      const isBodyFocused =
        document.activeElement === document.body ||
        (activeRegion?.hasAttribute('data-web-shell-focus-region') === true &&
          activeRegion.contains(containerRef.current));
      if (!isWithinContainer && !isBodyFocused) return;
      const view = viewRef.current;
      const followup = followupStateRef.current;
      const followupCompletion = getFollowupCompletion(
        view?.state.doc.toString() ?? '',
        followup?.suggestion,
      );
      if (
        view &&
        !view.hasFocus &&
        followup?.isVisible &&
        followupCompletion &&
        !isEditableTarget(event.target)
      ) {
        if (
          event.key === 'Tab' &&
          !event.shiftKey &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.altKey &&
          completionStatus(view.state) !== 'active'
        ) {
          event.preventDefault();
          view.dispatch({
            changes: {
              from: 0,
              to: view.state.doc.length,
              insert: followupCompletion,
            },
            selection: { anchor: followupCompletion.length },
            scrollIntoView: true,
          });
          view.focus();
          onAcceptFollowupRef.current?.('tab', { skipOnAccept: true });
          return;
        }
        if (
          event.key === 'ArrowRight' &&
          !event.shiftKey &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.altKey &&
          completionStatus(view.state) !== 'active'
        ) {
          event.preventDefault();
          view.dispatch({
            changes: {
              from: 0,
              to: view.state.doc.length,
              insert: followupCompletion,
            },
            selection: { anchor: followupCompletion.length },
            scrollIntoView: true,
          });
          view.focus();
          onAcceptFollowupRef.current?.('right', { skipOnAccept: true });
          return;
        }
      }
      // 【補足】ここからが「どこでも入力」の本体: 修飾キー無しの 1 文字キーで、他の入力要素が対象でなく、
      // エディタにフォーカスが無いとき、その文字をエディタに挿入してフォーカスを移す。
      // "/" ならスラッシュメニュー、"@" なら @ メニューを次のタスクで開く。
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key.length !== 1) return;
      if (isEditableTarget(event.target)) return;

      if (!view || view.hasFocus) return;

      event.preventDefault();
      if (
        event.key === '!' &&
        shellModeEnabledRef.current &&
        view.state.doc.toString() === ''
      ) {
        toggleShellMode();
        return;
      }
      const selection = view.state.selection.main;
      view.dispatch({
        changes: { from: selection.from, to: selection.to, insert: event.key },
        selection: { anchor: selection.from + event.key.length },
        scrollIntoView: true,
      });
      view.focus();
      if (event.key === '/') {
        window.setTimeout(() => {
          refreshSlashMenuForView(viewRef.current);
        }, 0);
      } else if (event.key === '@') {
        window.setTimeout(() => {
          const nextView = viewRef.current;
          if (nextView && nextView.hasFocus) {
            closeSlashMenu();
            refreshAtMenuForView(nextView);
          }
        }, 0);
      }
    };

    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [
    refreshAtMenuForView,
    closeSlashMenu,
    searchMode,
    dialogOpen,
    refreshSlashMenuForView,
    toggleShellMode,
  ]);

  // ---- Imperative methods ----
  // ---- 命令的メソッド ----
  // 【補足】EditorHandle / 公開 API（WebShellComposerApi）として外部から呼ばれる操作群。
  // 各メソッドはタッチ端末（textarea）とデスクトップ（CodeMirror）で分岐する。

  const focus = useCallback(() => {
    if (isTouchComposer) {
      (expandedTextareaRef.current ?? mobileTextareaRef.current)?.focus();
      return;
    }
    viewRef.current?.focus();
  }, [isTouchComposer]);

  // 【補足】テキストを挿入する（mode: 'replace' なら全置換）。特別扱い:
  // - "/" : 行頭が既に "/" なら挿入せずメニューだけ開く。他に入力があれば何もしない（メニューも開かない）。
  // - "@" : 直後が "@" ならカーソルを進めるだけ、直前が "@" なら挿入しない、直前が空白以外なら " @" を
  //   挿入する。挿入した "@" は autoTriggerRef に記録し、@ メニューを閉じたとき残っていれば消す。
  const insertText = useCallback(
    (text: string, options?: WebShellComposerTextOptions) => {
      if (isTouchComposer) {
        const el = expandedTextareaRef.current ?? mobileTextareaRef.current;
        if (text) {
          historyBrowseActiveRef.current = false;
          dismissedMobileSlashVersionRef.current = null;
          let nextText: string;
          let caret: number;
          if (options?.mode === 'replace') {
            nextText = text;
            caret = text.length;
            setMobileText(nextText);
          } else {
            const current = mobileTextRef.current;
            const start = el ? el.selectionStart : current.length;
            const end = el ? el.selectionEnd : current.length;
            caret = start + text.length;
            nextText = current.slice(0, start) + text + current.slice(end);
            setMobileText(nextText);
            // A controlled textarea resets the caret to the end when its
            // value changes; put it back after React re-renders, matching
            // the CodeMirror path's explicit selection anchor.
            // 制御された textarea は値が変わるとキャレットを末尾に戻してしまう。CodeMirror 経路で
            // 選択位置を明示しているのに合わせ、React の再描画後に元の位置へ戻す。
            const restoreCaret = () => {
              el?.setSelectionRange(caret, caret);
            };
            if (typeof requestAnimationFrame === 'function') {
              requestAnimationFrame(restoreCaret);
            } else {
              window.setTimeout(restoreCaret, 0);
            }
          }
          if (
            expandedTextareaRef.current !== null &&
            el === expandedTextareaRef.current
          ) {
            setSlashMenu(null);
          } else {
            mobileSelectionRef.current = [caret, caret];
            refreshSlashMenuForMobile(nextText, caret, caret);
          }
        }
        el?.focus();
        return;
      }
      const view = viewRef.current;
      if (!view || !text) {
        view?.focus();
        return;
      }
      if (options?.mode === 'replace') {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: text },
          effects: clearInlineTagsEffect.of(),
          selection: { anchor: text.length },
          scrollIntoView: true,
        });
        view.focus();
        return;
      }
      const selection = view.state.selection.main;
      let insert = text;
      let skipInsert = false;
      let caretOverride: number | null = null;
      const openAtMenu = text === '@';
      let openSlashMenu = text === '/';
      if (text === '/') {
        const line = view.state.doc.lineAt(selection.head);
        if (line.text.startsWith('/')) {
          skipInsert = true;
        } else if (view.state.doc.length > 0) {
          skipInsert = true;
          openSlashMenu = false;
        }
      } else if (text === '@') {
        const before =
          selection.from > 0
            ? view.state.doc.sliceString(selection.from - 1, selection.from)
            : '';
        const after = view.state.doc.sliceString(
          selection.from,
          selection.from + 1,
        );
        if (after === '@') {
          skipInsert = true;
          caretOverride = selection.from + 1;
        } else if (before === '@') {
          skipInsert = true;
        } else if (before && !/\s/.test(before)) {
          insert = ' @';
        }
      }
      if (!skipInsert) {
        view.dispatch({
          changes: { from: selection.from, to: selection.to, insert },
          selection: { anchor: selection.from + insert.length },
          scrollIntoView: true,
        });
        if (openAtMenu) {
          autoTriggerRef.current = { text: insert, from: selection.from };
        }
      } else if (caretOverride !== null) {
        view.dispatch({
          selection: { anchor: caretOverride },
          scrollIntoView: true,
        });
      }
      view.focus();
      if (openSlashMenu) {
        window.setTimeout(() => {
          refreshSlashMenuForView(viewRef.current);
        }, 0);
      } else if (openAtMenu) {
        window.setTimeout(() => {
          const nextView = viewRef.current;
          if (nextView && nextView.hasFocus) {
            closeSlashMenu();
            refreshAtMenuForView(nextView);
          }
        }, 0);
      }
    },
    [
      closeSlashMenu,
      isTouchComposer,
      refreshAtMenuForView,
      refreshSlashMenuForMobile,
      refreshSlashMenuForView,
      setMobileText,
      setSlashMenu,
    ],
  );

  const setComposing = useCallback((active: boolean) => {
    composingRef.current = active;
  }, []);

  // Touch editing-row keys. The direction keys stay live without a
  // suggestion (caret navigation the soft keyboard lacks); Up/Down mirror
  // desktop ArrowUp/ArrowDown for prompt/shell history recall at single-line
  // or document-edge boundaries, and Right doubles as the desktop ArrowRight
  // follow-up accept.
  // タッチ端末の編集行キー。方向キーは提案が無くても有効（ソフトキーボードに無いキャレット移動を補う）。
  // Up/Down は、1 行入力時や文書の端の境界ではデスクトップの ArrowUp/ArrowDown と同様にプロンプト/シェル
  // 履歴を呼び戻し、Right はデスクトップの ArrowRight と同じくフォローアップ提案の受け入れも兼ねる。
  const pressEditingKey = useCallback(
    (key: 'up' | 'down' | 'right' | 'slash') => {
      if (!isTouchComposer || composingRef.current) return;
      const el = expandedTextareaRef.current ?? mobileTextareaRef.current;
      if (!el) return;
      const text = mobileTextRef.current;
      mirrorHostsRef.current.add(el);
      if (key === 'right') {
        verticalColumnRef.current = null;
        verticalLineStartRef.current = null;
        const followup = followupStateRef.current;
        const completion = getFollowupCompletion(
          text,
          followup?.isVisible ? followup.suggestion : null,
        );
        // Only accept when there is an actual remainder: with the draft already
        // equal to the suggestion, Right must move the caret, not re-set the
        // same text and consume the suggestion.
        // 実際に残り部分があるときだけ受け入れる。下書きが既に提案と同じなら、Right は同じテキストを
        // 設定し直して提案を消費するのではなく、キャレットを動かさなければならない。
        if (completion && completion.length > text.length) {
          historyBrowseActiveRef.current = false;
          setMobileText(completion);
          const restoreCaret = () => {
            programmaticSelectionRef.current = [
              completion.length,
              completion.length,
            ];
            el.setSelectionRange(completion.length, completion.length);
            revealCaret(el, completion, completion.length);
          };
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(restoreCaret);
          } else {
            window.setTimeout(restoreCaret, 0);
          }
          el.focus();
          onAcceptFollowupRef.current?.('right', { skipOnAccept: true });
          return;
        }
      }
      if (key === 'slash') {
        verticalColumnRef.current = null;
        insertText('/');
        return;
      }
      const start = el.selectionStart ?? text.length;
      const end = el.selectionEnd ?? start;
      if (key === 'right') {
        // A grapheme step skips visual-line enumeration. Only the bounded
        // viewport reveal below may measure (and cache) the current layout.
        // 書記素 1 つ分の移動では表示行の列挙を行わない。現在のレイアウトを計測（およびキャッシュ）して
        // よいのは、下の範囲を限ったビューポート表示処理（revealCaret）だけ。
        const target = computeCaretTarget(text, start, end, 'right');
        programmaticSelectionRef.current = [target, target];
        el.focus();
        el.setSelectionRange(target, target);
        revealCaret(el, text, target);
        return;
      }
      const canRecallHistory =
        shellModeRef.current || arrowKeyHistoryEnabledRef.current;
      const history = shellModeRef.current
        ? shellHistoryActionsRef.current
        : historyActionsRef.current;
      const isBrowsingHistory =
        canRecallHistory && historyBrowseActiveRef.current;
      if (!isBrowsingHistory && slashMenuRef.current) {
        moveSlashCompletionSelection(key);
        return;
      }
      if (isBrowsingHistory) {
        closeSlashMenu();
      }
      // Up/down: only the visual lines around the caret are measured, and
      // the preferred column is written here alone — a horizontal or slash
      // move clears it above and must not write the pre-move column back.
      // At a wrap boundary the anchor is the line the last vertical move
      // landed on, not the line of the character after the caret.
      // 上下移動: 計測するのはキャレット周辺の表示行だけで、希望列（preferred column）を書き込むのはここだけ。
      // 横移動やスラッシュ操作は上で列をクリアしており、移動前の列を書き戻してはならない。
      // 折り返し境界では、アンカーはキャレット直後の文字の行ではなく、直前の縦移動が着地した行になる。
      // 【補足】atHistoryBoundary（1 行だけ、または先頭行で文頭/最終行で文末にいる）なら履歴を呼び戻し、
      // そうでなければ computeCaretTarget() で隣の表示行へキャレットを移す。
      const caret = el.selectionDirection === 'backward' ? start : end;
      const anchor =
        verticalLayoutKeyRef.current === touchLayoutFingerprint(el)
          ? (verticalLineStartRef.current ?? caret)
          : caret;
      const lineStarts = visualLineStartsAround(el, text, anchor);
      const currentIndex = lineIndexAt(lineStarts, anchor);
      const hasPrevRow = currentIndex > 0;
      const hasNextRow =
        currentIndex + 1 < lineStarts.length &&
        !(
          currentIndex + 1 === lineStarts.length - 1 &&
          lineStarts[currentIndex + 1] === text.length &&
          text[text.length - 1] !== '\n'
        );
      const isSingleVisualLine = !hasPrevRow && !hasNextRow;
      const isPagingHistory = isBrowsingHistory && history.isNavigating();
      const atHistoryBoundary =
        start === end &&
        ((isPagingHistory && !text.includes('\n')) ||
          isSingleVisualLine ||
          (key === 'up'
            ? !hasPrevRow && caret === 0
            : !hasNextRow && caret === text.length));

      if (atHistoryBoundary) {
        const applyMobileHistoryEntry = (nextText: string) => {
          verticalColumnRef.current = null;
          verticalLineStartRef.current = null;
          verticalLayoutKeyRef.current = null;
          closeSlashMenu();
          clearRestoredComposerTags();
          setMobileText(nextText);
          const restoreCaret = () => {
            if (!el.isConnected) return;
            programmaticSelectionRef.current = [
              nextText.length,
              nextText.length,
            ];
            el.setSelectionRange(nextText.length, nextText.length);
            revealCaret(el, nextText, nextText.length);
          };
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(restoreCaret);
          } else {
            window.setTimeout(restoreCaret, 0);
          }
          el.focus();
        };

        if (key === 'up') {
          if (
            !shellModeRef.current &&
            queuedMessagesRef.current.length > 0 &&
            onPopQueuedMessagesRef.current?.()
          ) {
            return;
          }
          if (canRecallHistory) {
            if (!isBrowsingHistory) {
              saveCurrentDraftRef.current();
              void syncRemoteHistoryRef.current(
                shellModeRef.current ? 'shell' : 'prompt',
              );
            }
            const prev = history.navigateUp(text);
            if (prev !== null) {
              rememberHistoryDraftTags();
              historyBrowseActiveRef.current = true;
              applyMobileHistoryEntry(prev);
              return;
            }
          }
        } else if (canRecallHistory) {
          const next = history.navigateDown();
          if (next !== null) {
            const returningToDraft = !history.isNavigating();
            historyBrowseActiveRef.current = !returningToDraft;
            applyMobileHistoryEntry(next);
            if (returningToDraft) {
              restoreHistoryDraftTags();
            }
            return;
          }
        }
      }

      const column =
        verticalColumnRef.current ??
        caretGraphemeColumn(text, anchor, lineStarts);
      const targetIndex = Math.max(
        0,
        Math.min(lineStarts.length - 1, currentIndex + (key === 'up' ? -1 : 1)),
      );
      const target = computeCaretTarget(
        text,
        anchor,
        anchor,
        key,
        lineStarts,
        column,
        el.selectionDirection,
      );
      verticalColumnRef.current = column;
      // A soft-wrap clamp can equal the next line's start; lineIndexAt(target)
      // would then remember that next line instead of the actual destination.
      // ソフト折り返しで丸めた結果が次の行の先頭と等しくなることがあり、その場合 lineIndexAt(target) は
      // 実際の移動先ではなく次の行を覚えてしまう。そのため移動先の行は targetIndex から直接決める。
      verticalLineStartRef.current = lineStarts[targetIndex];
      verticalLayoutKeyRef.current = touchLayoutFingerprint(el);
      programmaticSelectionRef.current = [target, target];
      el.focus();
      el.setSelectionRange(target, target);
      // Reveal after focus: focus-linked styles can change the layout.
      // フォーカスの後に表示位置を調整する。フォーカスに連動するスタイルがレイアウトを変え得るため。
      revealCaret(el, text, target);
    },
    [
      clearRestoredComposerTags,
      closeSlashMenu,
      insertText,
      isTouchComposer,
      moveSlashCompletionSelection,
      rememberHistoryDraftTags,
      restoreHistoryDraftTags,
      setMobileText,
    ],
  );

  // 【補足】ユーザー操作で選択位置が変わったとき（onSelect 等から）縦移動の希望列をリセットする。
  // 自分で setSelectionRange した位置と一致する場合はリセットしない（programmaticSelectionRef の例外）。
  const resetVerticalColumn = useCallback(() => {
    const el = expandedTextareaRef.current ?? mobileTextareaRef.current;
    const programmatic = programmaticSelectionRef.current;
    if (
      el &&
      programmatic &&
      el.selectionStart === programmatic[0] &&
      el.selectionEnd === programmatic[1]
    ) {
      return;
    }
    verticalColumnRef.current = null;
    verticalLineStartRef.current = null;
    verticalLayoutKeyRef.current = null;
  }, []);

  const getText = useCallback(() => {
    if (isTouchComposer) return mobileTextRef.current;
    return viewRef.current?.state.doc.toString() ?? '';
  }, [isTouchComposer]);

  // 【補足】現在の入力を送信せずに入力履歴へ保存する（ローカル + 可能ならワークスペースのリモート履歴）。
  // handle（EditorHandle / WebShellComposerApi）の saveCurrentDraftToHistory としてホストに公開される。
  // シェルモード中は保存しない。リモート保存は履歴 1 件の最大文字数（MAX_INPUT_HISTORY_ENTRY_CHARS）以下の場合のみ。
  const saveCurrentDraftToHistory = useCallback(() => {
    if (!composerMountedRef.current || shellModeRef.current) return;
    const text = getText().trim();
    if (!text) return;
    historyActionsRef.current.push(text, { keepLocalOnRemoteMiss: true });

    if (
      !remoteHistoryEnabledRef.current ||
      text.length > MAX_INPUT_HISTORY_ENTRY_CHARS
    ) {
      return;
    }
    const target = inputHistoryTargetRef.current;
    const recordInputHistory =
      workspaceRef.current?.actions?.recordInputHistory;
    if (!target || typeof recordInputHistory !== 'function') return;
    void recordInputHistory({
      kind: 'prompt',
      entry: text,
      workspaceId: target.workspaceId,
    }).catch(() => {});
  }, [getText]);

  const setText = useCallback(
    (text: string) => {
      if (isTouchComposer) {
        // Unlike the CodeMirror path, no focus: on touch devices a
        // programmatic focus would pop the virtual keyboard unexpectedly.
        // CodeMirror 経路と違いフォーカスはしない。タッチ端末でプログラムからフォーカスすると、
        // 仮想キーボードが予期せず出てきてしまうため。
        historyBrowseActiveRef.current = false;
        dismissedMobileSlashVersionRef.current = null;
        mobileSelectionRef.current = [text.length, text.length];
        pendingMobileCaretRef.current = null;
        setMobileText(text);
        refreshSlashMenuForMobile(text, text.length, text.length);
        return;
      }
      const view = viewRef.current;
      if (!view) return;
      if (restoredInputAnnotationsRef.current.length > 0) {
        const currentText = view.state.doc.toString();
        if (currentText !== text) {
          restoredInputAnnotationsRef.current =
            mapRestoredInputAnnotationsAfterTextChange(
              restoredInputAnnotationsRef.current,
              currentText,
              text,
            );
          skipNextRestoredAnnotationMappingRef.current = true;
        }
      }
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
        effects: clearInlineTagsEffect.of(),
        selection: { anchor: text.length },
        scrollIntoView: true,
      });
      view.focus();
    },
    [isTouchComposer, refreshSlashMenuForMobile, setMobileText],
  );

  const removeInlineTags = useCallback(
    (predicate?: (tag: WebShellComposerTag) => boolean) => {
      const view = viewRef.current;
      if (!view) return;
      if (!historyBrowseActiveRef.current) restoreDeferredDraftReferences();
      const changes: Array<{ from: number; to: number; insert: string }> = [];
      view.state
        .field(inlineComposerTagField)
        .between(0, view.state.doc.length, (from, to, value) => {
          const tag = (value.spec as Partial<InlineTagDecorationSpec>).tag;
          if (tag && (!predicate || predicate(tag))) {
            changes.push({ from, to, insert: '' });
          }
        });
      if (changes.length === 0) return;
      view.dispatch({
        changes: normalizeInlineTagRemovalChanges(view, changes),
        effects: removeInlineTagEffect.of({ predicate }),
        scrollIntoView: true,
      });
    },
    [restoreDeferredDraftReferences],
  );

  // 【補足】入力欄のクリア。text（既定 true）で本文・入力注釈・添付を、tags（既定 true）で上部タグを消す。
  // 本文を残してタグだけ消す場合は、インラインタグも個別に削除する。
  const clear = useCallback(
    (options?: { text?: boolean; tags?: boolean }) => {
      const clearTextOpt = options?.text ?? true;
      const clearTags = options?.tags ?? true;
      if (clearTextOpt) historyBrowseActiveRef.current = false;
      const view = viewRef.current;
      if (clearTextOpt && view && view.state.doc.length > 0) {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: '' },
          effects: clearInlineTagsEffect.of(),
        });
      }
      if (clearTextOpt && isTouchComposer) {
        setMobileText('');
        mobileSelectionRef.current = [0, 0];
        pendingMobileCaretRef.current = null;
        setSlashMenu(null);
      }
      if (clearTextOpt) {
        restoredInputAnnotationsRef.current = [];
        resetImageIngestion();
        forgetDraftAttachments(draftIdentityRef.current.storageKey);
      }
      if (clearTags) {
        composerTagsRef.current = [];
        setComposerTags([]);
        if (persistFileReferencesRef.current) scheduleDraftSaveRef.current();
        if (!clearTextOpt) {
          removeInlineTags();
        }
      }
    },
    [
      forgetDraftAttachments,
      isTouchComposer,
      removeInlineTags,
      resetImageIngestion,
      setComposerTags,
      setMobileText,
      setSlashMenu,
    ],
  );

  const clearText = useCallback(() => {
    clear({ text: true, tags: false });
  }, [clear]);

  const addTags = useCallback(
    (
      tags: readonly WebShellComposerTag[],
      tagOptions?: WebShellComposerTagOptions,
    ) => {
      if (tags.length === 0) return;
      // The textarea backend has no inline tag chips; inline requests fall
      // through to the top placement below.
      // textarea バックエンドにはインラインタグのチップが無いので、インライン指定は下の上部配置にフォールスルーする。
      // 【補足】インライン配置: タグをシリアライズ文字列として空白区切りで挿入し、各範囲にタグを付ける。
      // position: 'end' は末尾に追記（アップロード完了など非同期の追加向け）、それ以外は選択範囲を置き換える。
      // 上部配置: 同じ id のタグは置き換え、無ければ追加する。
      if (tagOptions?.placement === 'inline' && !isTouchComposer) {
        const view = viewRef.current;
        if (!view) return;
        const appendToEnd = tagOptions.position === 'end';
        const selection = view.state.selection.main;
        const insertAt = appendToEnd ? view.state.doc.length : selection.from;
        const replaceTo = appendToEnd ? view.state.doc.length : selection.to;
        // The mention parser needs a boundary before `@`, so separate an
        // appended reference from preceding non-whitespace text.
        // メンションのパーサーは `@` の前に区切りを必要とするので、末尾に追記する参照は直前の
        // 空白以外のテキストから空白で切り離す。
        const separator =
          appendToEnd &&
          view.state.doc.length > 0 &&
          !/\s/.test(view.state.doc.sliceString(view.state.doc.length - 1))
            ? ' '
            : '';
        let at = insertAt + separator.length;
        const ranges: InlineTagRange[] = [];
        const insert = tags
          .map((tag) => {
            const tagText = serializeComposerTag(tag);
            ranges.push({ from: at, to: at + tagText.length, tag });
            at += tagText.length + 1;
            return tagText;
          })
          .join(' ');
        const text = insert ? `${separator}${insert} ` : '';
        view.dispatch({
          changes: { from: insertAt, to: replaceTo, insert: text },
          effects:
            ranges.length > 0
              ? ranges.map((range) =>
                  addInlineTagEffect.of({
                    ...range,
                    tag: resolveComposerTagIcon(range.tag),
                  }),
                )
              : undefined,
          // End placement serves async completions (uploads): never move the
          // caret or scroll the viewport while the user types elsewhere.
          // 末尾配置は非同期の完了（アップロード）向け。ユーザーが別の場所で入力している間に、
          // キャレットを動かしたりビューポートをスクロールしたりしてはならない。
          selection: appendToEnd
            ? undefined
            : { anchor: insertAt + text.length },
          scrollIntoView: !appendToEnd,
        });
        // An asynchronous completion (upload) must not steal focus from
        // whatever control the user moved to while it was in flight.
        // 非同期の完了（アップロード）は、その処理中にユーザーが移動した先の入力からフォーカスを奪ってはならない。
        if (!appendToEnd || view.hasFocus) view.focus();
        return;
      }
      setComposerTags((current) => {
        const next = [...current];
        for (const tag of tags) {
          const existingIndex = next.findIndex((item) => item.id === tag.id);
          if (existingIndex >= 0) {
            next[existingIndex] = tag;
          } else {
            next.push(tag);
          }
        }
        return next;
      });
    },
    [isTouchComposer, resolveComposerTagIcon, setComposerTags],
  );

  const removeTopTag = useCallback(
    (id: string) => {
      setComposerTags((current) => {
        const next = current.filter(
          (tag) => tag.id !== id || tag.removable === false,
        );
        return next.length === current.length ? current : next;
      });
      removeInlineTags((tag) => tag.id === id && tag.removable !== false);
    },
    [removeInlineTags, setComposerTags],
  );

  const hasInput = useCallback(() => {
    const text = isTouchComposer
      ? mobileTextRef.current
      : (viewRef.current?.state.doc.toString() ?? '');
    return (
      text.trim().length > 0 ||
      composerTagsRef.current.length > 0 ||
      pastedImagesRef.current.length > 0 ||
      pastedFilesRef.current.length > 0
    );
  }, [isTouchComposer]);

  const hasAttachments = useCallback(() => {
    if (!historyBrowseActiveRef.current) restoreDeferredDraftReferences();
    const inlineTags = viewRef.current
      ? getInlineComposerTags(viewRef.current)
      : [];
    return (
      inlineTags.length > 0 ||
      composerTagsRef.current.length > 0 ||
      pastedImagesRef.current.length > 0 ||
      pastedFilesRef.current.length > 0
    );
  }, [restoreDeferredDraftReferences]);

  // 【補足】公開 API の submit。input の内容で送信内容を切り替える:
  // - 引数なし: 現在の入力欄の内容をそのまま送信（フォローアップ提案も対象）。
  // - tagPlacement 'inline': input.text と（指定が無ければ現在の）インラインタグで送信。
  // - text のみ指定で入力欄にインラインタグがある: そのタグを引き継いで送信。
  // - それ以外: input.text と input.tags（無ければ空）で送信。
  const submit = useCallback(
    (input?: WebShellComposerInput) => {
      const view = viewRef.current;
      if (!view && !isTouchComposer) return;
      if (
        input?.tags === undefined &&
        (input?.text !== undefined || input?.tagPlacement === 'inline') &&
        !historyBrowseActiveRef.current
      ) {
        restoreDeferredDraftReferences();
      }
      const inlineTags = view ? getInlineComposerTags(view) : [];
      if (input?.tagPlacement === 'inline') {
        submitTextRef.current(view, input.text ?? '', input.tags ?? inlineTags);
        return;
      }
      if (
        input?.text !== undefined &&
        input.tags === undefined &&
        inlineTags.length > 0
      ) {
        submitTextRef.current(view, input.text, inlineTags);
        return;
      }
      submitTextRef.current(
        view,
        input?.text,
        input ? (input.tags ?? []) : undefined,
      );
    },
    [isTouchComposer, restoreDeferredDraftReferences],
  );

  // 【補足】直前のプロンプト（スラッシュコマンド・シェルコマンドを除く最後の履歴）を再送信する。
  // 送信ガード条件は submitGuardsBlock と同じ内容をここで個別に判定している。
  const retryLast = useCallback(() => {
    if (
      disabledRef.current ||
      submitDisabledRef.current ||
      activeDraftAttachmentRestoreRef.current !== null ||
      (sharedDraftRef.current?.session.pendingBatches ??
        imageIngestionLaneRef.current.pendingBatches) > 0 ||
      workspaceUploadBusyRef.current
    ) {
      return;
    }
    const last = historyActionsRef.current.getLastEntry(
      (e) => !e.startsWith('/') && !e.startsWith('!'),
    );
    if (!last) return;
    const accepted = onSubmitRef.current(last);
    if (accepted === false) return;
    pastedImagesRef.current = [];
    pastedFilesRef.current = [];
    restoredInputAnnotationsRef.current = [];
    setPastedImages([]);
    setPastedFiles([]);
    forgetDraftAttachments(draftIdentityRef.current.storageKey);
  }, [forgetDraftAttachments]);

  const replaceEditorText = useCallback(
    (text: string) => {
      if (isTouchComposer) {
        setMobileText(text);
        mobileSelectionRef.current = [text.length, text.length];
        pendingMobileCaretRef.current = null;
        setSlashMenu(null);
        return;
      }
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
        selection: { anchor: text.length },
        scrollIntoView: true,
      });
    },
    [isTouchComposer, setMobileText, setSlashMenu],
  );

  // ---- composerInput sync ----
  // ---- composerInput の同期 ----

  // 【補足】ホストが props の composerInput（と版番号 composerInputVersion）で入力欄の内容を
  // 外から設定する仕組み。版番号が変わるたびに実行され、テキスト・タグ・添付クリアを反映し、
  // submit 指定があれば次のタスクで送信する。送信前に添付の復元完了を await し、その間に
  // 下書きや本文が変わっていたら（cancelled や doc 不一致）送信しない。
  useEffect(() => {
    const input = composerInputRef.current;
    if (!input) return;
    const view = viewRef.current;
    if (!view && !isTouchComposer) return;
    const draft = draftIdentityRef.current;
    let cancelled = false;
    const submitWhenReady = async () => {
      const doc = view?.state.doc;
      const textVersion = mobileTextVersionRef.current;
      await activeDraftAttachmentRestoreRef.current?.loaded;
      if (
        !cancelled &&
        draftIdentityRef.current === draft &&
        (view
          ? view.state.doc === doc
          : mobileTextVersionRef.current === textVersion)
      ) {
        submit(input);
      }
    };

    if (input.clearAttachments) {
      pastedImagesRef.current = [];
      pastedFilesRef.current = [];
      restoredInputAnnotationsRef.current = [];
      setPastedImages([]);
      setPastedFiles([]);
      forgetDraftAttachments(draftIdentityRef.current.storageKey);
    }

    const tagPlacement = input.tagPlacement ?? 'top';
    if (input.tags !== undefined && tagPlacement === 'top') {
      setComposerTags([...input.tags]);
    }
    if (!view) {
      // Mobile textarea backend: inline tag chips are not supported, so
      // inline tags fall back to the top placement and only the plain text
      // is seeded. No programmatic focus — that would pop the virtual
      // keyboard outside a user gesture.
      // モバイル textarea バックエンド: インラインタグのチップに対応していないので、インラインタグは上部配置に
      // フォールバックし、素のテキストだけを設定する。プログラムによるフォーカスはしない（ユーザー操作外で
      // 仮想キーボードが出てしまうため）。
      if (input.tags !== undefined && tagPlacement === 'inline') {
        setComposerTags([...input.tags]);
      }
      if (input.text !== undefined) {
        historyBrowseActiveRef.current = false;
        setMobileText(input.text);
        mobileSelectionRef.current = [input.text.length, input.text.length];
        pendingMobileCaretRef.current = null;
        setSlashMenu(null);
      }
      let submitTimer: number | null = null;
      if (input.submit) {
        submitTimer = window.setTimeout(() => {
          void submitWhenReady();
        }, 0);
      }
      return () => {
        cancelled = true;
        if (submitTimer !== null) {
          window.clearTimeout(submitTimer);
        }
      };
    }
    if (input.text !== undefined || tagPlacement === 'inline') {
      const inlineTags =
        tagPlacement === 'inline' ? [...(input.tags ?? [])] : [];
      const inlineText = inlineTags.map(serializeComposerTag).join(' ');
      const nextText =
        tagPlacement === 'inline'
          ? inlineText && input.text
            ? `${inlineText} ${input.text}`
            : inlineText || (input.text ?? '')
          : (input.text ?? '');
      const effects: StateEffect<unknown>[] = [clearInlineTagsEffect.of()];
      if (inlineTags.length > 0) {
        let from = 0;
        for (const tag of inlineTags) {
          const tagText = serializeComposerTag(tag);
          effects.push(
            addInlineTagEffect.of({
              from,
              to: from + tagText.length,
              tag: resolveComposerTagIcon(tag),
            }),
          );
          from += tagText.length + 1;
        }
      }
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: nextText },
        effects,
        selection: { anchor: nextText.length },
        scrollIntoView: true,
      });
    } else {
      view.dispatch({ effects: clearInlineTagsEffect.of() });
    }
    if (
      (input.text !== undefined || input.submit) &&
      !isCoarsePointerDevice()
    ) {
      view.focus();
    }
    let submitTimer: number | null = null;
    if (input.submit) {
      submitTimer = window.setTimeout(() => {
        void submitWhenReady();
      }, 0);
    }
    return () => {
      cancelled = true;
      if (submitTimer !== null) {
        window.clearTimeout(submitTimer);
      }
    };
  }, [
    composerInputVersion,
    forgetDraftAttachments,
    isTouchComposer,
    resolveComposerTagIcon,
    setComposerTags,
    setMobileText,
    setSlashMenu,
    submit,
  ]);

  // ---- Search state ----
  // ---- 履歴検索の状態 ----

  // 【補足】履歴検索を閉じる。restoreDraft が true なら検索開始前の入力（searchDraftRef）に戻す。
  // 検索中はパネル外を左クリック/タッチすると、元の入力に戻して閉じる（下の effect）。
  const closeSearch = useCallback(
    (restoreDraft: boolean, keepFocus = true) => {
      if (restoreDraft) {
        replaceEditorText(searchDraftRef.current);
      }
      setSearchMode(false);
      setSearchQuery('');
      setSearchMatches([]);
      setSearchActiveIndex(0);
      const history = shellModeRef.current
        ? shellHistoryActionsRef.current
        : historyActionsRef.current;
      history.resetSearch();
      if (keepFocus) focus();
    },
    [focus, replaceEditorText],
  );

  useEffect(() => {
    if (!searchMode) return;
    const onPointerOutside = (event: Event) => {
      if (event instanceof MouseEvent && event.button !== 0) return;
      if (event.defaultPrevented) return;
      const panel = searchUiRef.current;
      const target = event.target;
      if (panel && target instanceof Node && !panel.contains(target)) {
        closeSearch(true, false);
      }
    };
    window.addEventListener('mousedown', onPointerOutside);
    window.addEventListener('touchstart', onPointerOutside);
    return () => {
      window.removeEventListener('mousedown', onPointerOutside);
      window.removeEventListener('touchstart', onPointerOutside);
    };
  }, [searchMode, closeSearch]);

  // 【補足】検索結果の 1 件を送信する。プロンプトモードでは入力欄に復元してから通常の送信経路
  // （submitTextRef）を使う。シェルモードでは "!" を付けて onSubmit を直接呼び、拒否されたら入力欄に戻す。
  const submitSearchMatch = useCallback(
    (match: string) => {
      if (
        disabledRef.current ||
        submitDisabledRef.current ||
        activeDraftAttachmentRestoreRef.current !== null ||
        (sharedDraftRef.current?.session.pendingBatches ??
          imageIngestionLaneRef.current.pendingBatches) > 0 ||
        workspaceUploadBusyRef.current
      ) {
        return;
      }
      const view = viewRef.current;
      if (!view && !isTouchComposer) return;
      closeSearch(false);
      if (!shellModeRef.current) {
        restoreSelectedHistoryMatch(match);
        submitTextRef.current(view, undefined, undefined, true);
        return;
      }
      const text = match.trim();
      if (!text) return;
      const images = pastedImagesRef.current;
      const files = pastedFilesRef.current;
      const accepted = onSubmitRef.current(
        `!${text}`,
        images.length > 0 ? [...images] : undefined,
        files.length > 0 ? [...files] : undefined,
      );
      if (accepted === false) {
        restoreSelectedHistoryMatch(match);
        // The restore armed the browse flag (and so skipped scheduling a
        // save), but a rejected submit leaves the entry as the live draft:
        // re-arm persistence and schedule the save explicitly.
        // 復元処理で閲覧中フラグが立った（そのため保存の予約がスキップされた）が、送信が拒否されたので
        // そのエントリが現在の下書きとして残る。永続化を再開し、保存を明示的に予約する。
        historyBrowseActiveRef.current = false;
        scheduleDraftSaveRef.current();
        return;
      }
      onDismissFollowupRef.current?.();
      shellHistoryActionsRef.current.push(text);
      shellHistoryActionsRef.current.reset();
      historyDraftComposerTagsRef.current.shell = null;
      pastedImagesRef.current = [];
      pastedFilesRef.current = [];
      restoredInputAnnotationsRef.current = [];
      setPastedImages([]);
      setPastedFiles([]);
      forgetDraftAttachments(draftIdentityRef.current.storageKey);
      replaceEditorText('');
    },
    [
      closeSearch,
      forgetDraftAttachments,
      isTouchComposer,
      replaceEditorText,
      restoreSelectedHistoryMatch,
    ],
  );

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // While an IME is composing, keys belong to the IME. For example, Enter
    // commits the candidate instead of submitting the history search.
    // IME で変換中のキーは IME のもの。例えば Enter は履歴検索の送信ではなく候補の確定になる。
    // 【補足】Esc: 元の入力に戻して閉じる / Tab: 選択中の結果を入力欄へ戻すだけ / Enter: 送信 /
    // Ctrl+R: 次の一致へ移動（末尾から先頭へ循環）。
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeSearch(true);
    } else if (e.key === 'Tab') {
      e.preventDefault();
      const match = searchMatches[searchActiveIndex];
      if (match) {
        restoreSelectedHistoryMatch(match);
      }
      closeSearch(false);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const match = searchMatches[searchActiveIndex];
      if (match) {
        submitSearchMatch(match);
      } else {
        closeSearch(false);
      }
    } else if (e.key === 'r' && e.ctrlKey) {
      e.preventDefault();
      if (searchMatches.length > 0) {
        setSearchActiveIndex((index) => (index + 1) % searchMatches.length);
      }
    }
  };

  const runHistorySearch = (q: string) => {
    const history = shellModeRef.current
      ? shellHistoryActionsRef.current
      : historyActionsRef.current;
    setSearchMatches(getSearchMatches(q));
    setSearchActiveIndex(0);
    history.resetSearch();
  };

  // 【補足】IME 変換中は検索を実行せず、変換確定（compositionend）時に検索する。
  const handleSearchInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const q = e.target.value;
    setSearchQuery(q);
    if ((e.nativeEvent as InputEvent).isComposing) return;
    runHistorySearch(q);
  };

  const handleSearchCompositionEnd = (
    e: React.CompositionEvent<HTMLInputElement>,
  ) => {
    const q = e.currentTarget.value;
    setSearchQuery(q);
    runHistorySearch(q);
  };

  const removeImage = useCallback(
    (index: number) => {
      const next = pastedImagesRef.current.filter((_, idx) => idx !== index);
      pastedImagesRef.current = next;
      setPastedImages(next);
      syncDraftAttachments(draftIdentityRef.current.storageKey);
    },
    [syncDraftAttachments],
  );

  const removeFile = useCallback(
    (index: number) => {
      const next = pastedFilesRef.current.filter((_, idx) => idx !== index);
      pastedFilesRef.current = next;
      setPastedFiles(next);
      syncDraftAttachments(draftIdentityRef.current.storageKey);
    },
    [syncDraftAttachments],
  );

  /**
   * Moves a folded paste into the editor: the card disappears and the text
   * lands at the caret as one undoable edit. There is no way back, so this is
   * the user's explicit choice rather than a toggle.
   *
   * 日本語
   * 折りたたんだ貼り付けをエディタへ戻す: カードが消え、テキストはキャレット位置に 1 回で取り消せる
   * 編集として挿入される。元に戻す手段は無いので、切り替えではなくユーザーの明示的な選択とする。
   * 【補足】isolateHistory.of('full') で、この挿入を前後の編集とまとめず単独の Undo 単位にする。
   */
  const expandPastedText = useCallback(
    (index: number) => {
      const file = pastedFilesRef.current[index];
      if (!file || file.text === undefined) return;
      const view = viewRef.current;
      if (view) {
        view.dispatch({
          ...view.state.replaceSelection(file.text),
          annotations: isolateHistory.of('full'),
          scrollIntoView: true,
        });
        view.focus();
      } else {
        if (!mobileTextareaRef.current) return;
        insertText(file.text);
      }
      removeFile(index);
    },
    [insertText, removeFile],
  );

  // ---- Computed ----
  // ---- 算出される値 ----

  // The content-independent submit guards, mirroring submitGuardsBlock (the
  // ref-based predicate the submit path enforces). Render sites use this to
  // relax only the content term of canSubmit — e.g. an active dictation —
  // without discarding the guards themselves.
  // 内容に依存しない送信ガード。submitGuardsBlock（送信経路が課す ref ベースの判定）と対応している。
  // 描画箇所はこれを使い、canSubmit の内容条件だけを緩める（例: 音声入力中）が、ガード自体は捨てない。
  // 【補足】submitGuardsBlock は ref（即時値）、こちらは state（再描画用）から計算する点が異なる。
  const submitBlocked =
    disabled ||
    submitDisabled ||
    draftAttachmentsRestoring ||
    pendingImageBatchCount > 0 ||
    workspaceUploadBusy;
  const canSubmit = !submitBlocked && hasContent;
  const showShortcutHints =
    !shellMode &&
    !searchMode &&
    !followupState?.isVisible &&
    !disabled &&
    !dialogOpen;

  // ---- Imperative handle ----
  // ---- 命令的ハンドル ----
  // 【補足】restoreImages / restoreFiles / restoreInputAnnotations は、送信失敗時などにホストが
  // 添付や注釈を入力欄へ戻すための API。handle（useMemo で安定化した EditorHandle）にまとめて返す。

  const restoreImages = useCallback(
    (images: readonly PromptImage[]) => {
      const next = [...pastedImagesRef.current, ...images];
      pastedImagesRef.current = next;
      setPastedImages(next);
      syncDraftAttachments(draftIdentityRef.current.storageKey);
    },
    [syncDraftAttachments],
  );
  const restoreFiles = useCallback(
    (files: readonly PromptFile[]) => {
      const taken = new Set(pastedFilesRef.current.map((file) => file.name));
      const named = files.map((file) => {
        const name = dedupeAttachmentName(
          sanitizeAttachmentName(file.name),
          taken,
        );
        taken.add(name);
        return { ...file, name };
      });
      const next = [...pastedFilesRef.current, ...named];
      pastedFilesRef.current = next;
      setPastedFiles(next);
      syncDraftAttachments(draftIdentityRef.current.storageKey);
    },
    [syncDraftAttachments],
  );
  const restoreInputAnnotations = useCallback(
    (inputAnnotations: readonly DaemonInputAnnotation[]) => {
      const restored = new Map(
        restoredInputAnnotationsRef.current.map((annotation) => [
          `${annotation.start}:${annotation.end}:${annotation.text}:${annotation.reference.id}`,
          annotation,
        ]),
      );
      for (const annotation of inputAnnotations) {
        restored.set(
          `${annotation.start}:${annotation.end}:${annotation.text}:${annotation.reference.id}`,
          annotation,
        );
      }
      restoredInputAnnotationsRef.current = [...restored.values()].sort(
        (left, right) => left.start - right.start,
      );
      publishDraftContentRef.current();
    },
    [],
  );
  const handle = useMemo<EditorHandle>(() => {
    return {
      clearText,
      clear,
      focus,
      getText,
      hasAttachments,
      hasInput,
      setText,
      saveCurrentDraftToHistory,
      addTags,
      removeTag: removeTopTag,
      insertText,
      retryLast,
      restoreImages,
      restoreFiles,
      restoreInputAnnotations,
      submit,
    };
  }, [
    addTags,
    clear,
    clearText,
    focus,
    getText,
    hasAttachments,
    hasInput,
    insertText,
    removeTopTag,
    restoreImages,
    restoreFiles,
    restoreInputAnnotations,
    retryLast,
    saveCurrentDraftToHistory,
    setText,
    submit,
  ]);

  // 【補足】フックの戻り値（UseComposerCoreReturn）。mobileComposer はタッチ端末のときだけ値を持つ。
  // submitText は送信ボタン用で、prepareSubmit があれば Enter キーと同様に非同期で確定処理してから送信する。
  // （オブジェクトリテラル内で useCallback を呼んでいるが、毎回同じ順序で呼ばれるのでフックの規則には反しない）
  return {
    containerRef,
    viewRef,
    workspaceActionsRef,
    mobileComposer: isTouchComposer
      ? {
          textareaRef: mobileTextareaCallbackRef,
          expandedTextareaRef: expandedTextareaCallbackRef,
          value: mobileText,
          onChange: handleMobileChange,
          onSelect: handleMobileSelect,
          onKeyDown: handleMobileKeyDown,
          onBlur: handleMobileBlur,
          placeholder: composerPlaceholder,
        }
      : null,
    focus,
    submitText: useCallback(() => {
      const view = viewRef.current;
      if (!view && !isTouchComposer) return;
      if (!prepareSubmitRef.current || submitGuardsBlock()) {
        submitTextRef.current(view);
        return;
      }
      const identity = composerIdentityRef.current;
      void (async () => {
        if (!(await prepareForSubmit())) return;
        const currentView = viewRef.current;
        if (
          !composerMountedRef.current ||
          !submitIdentityMatches(identity) ||
          (!currentView && !isTouchComposer)
        ) {
          return;
        }
        submitTextRef.current(currentView);
      })();
    }, [
      isTouchComposer,
      prepareForSubmit,
      submitGuardsBlock,
      submitIdentityMatches,
    ]),
    clearText,
    getText,
    hasInput,
    hasAttachments:
      hasInlineTags ||
      composerTags.length > 0 ||
      pastedImages.length > 0 ||
      pastedFiles.length > 0,
    hasContent,
    canSubmit,
    submitBlocked,
    submitPreparing,
    pendingImageBatchCount,
    imageDragActive,
    clearImageDragState,
    ingestFiles,
    imageTransferHandlers,
    handle,
    pastedImages,
    removeImage,
    pastedFiles,
    removeFile,
    expandPastedText,
    composerTags,
    removeTopTag,
    addTags,
    removeInlineTags,
    insertText,
    pressEditingKey,
    resetVerticalColumn,
    setComposing,
    setText,
    submit,
    clear,
    retryLast,
    replaceEditorText,
    shellMode,
    setShellMode,
    toggleShellMode,
    currentMode,
    sessionName,
    searchState: {
      searchMode,
      searchQuery,
      searchMatches,
      searchActiveIndex,
      searchInputRef,
      searchUiRef,
      openHistorySearch,
      closeSearch,
      submitSearchMatch,
      restoreSearchMatch: restoreSelectedHistoryMatch,
      handleSearchKeyDown,
      handleSearchInput,
      handleSearchCompositionEnd,
    },
    showShortcutHints,
    followupState:
      followupState as UseDaemonFollowupSuggestionReturn['followupState'],
    disabled,
    onAcceptFollowup:
      onAcceptFollowup as UseDaemonFollowupSuggestionReturn['onAcceptFollowup'],
    onDismissFollowup:
      onDismissFollowup as UseDaemonFollowupSuggestionReturn['onDismissFollowup'],
    slashMenu,
    openSlashMenu,
    closeSlashMenu,
    selectSlashCompletion,
    acceptSlashCompletion,
    atMenu: atMenu.state,
    closeAtMenu,
    selectAtCompletion: atMenu.select,
    acceptAtCompletion: atMenu.accept,
    enterAtCategory: atMenu.enterCategory,
    backAtCategories: atMenu.backToCategories,
    updateAtSearch: atMenu.updateSearch,
    selectAtTab: atMenu.selectTab,
  };
}
