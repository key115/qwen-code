/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenTUI 画面のスクリーンリーダー（視覚障害者向け読み上げソフト）対応。
// OpenTUI は画面をセル単位で塗り替えるため、そのままでは読み上げソフトが内容を追えない。そこで、
// 毎フレーム描画後に Renderable ツリー（画面部品の木構造）を走査し、id に `screen-reader-*` が付いた
// 部品の「意味的な値」（テキスト・入力値・選択状態など）を読み取り、プレーンテキストとして
// ScreenReaderOutputWriter（a11y-screen-reader.ts）に書き出す。
//   - 静的領域（appendStatic）: 確定した会話・通知など、一度だけ読み上げて追記するもの
//   - 動的領域（updateDynamic）: 入力欄など、その場で書き換わるもの
// 同じ内容を何度も読み上げないよう、行ごとに前回の文字列を覚えて重複排除（dedupe）している。
// 主な呼び出し元: start-opentui-ui.tsx（スクリーンリーダーモード時に new ScreenReaderPresentation(...) し、
// observeFrames でフレームイベントを購読する）。各画面部品側は id="screen-reader-..." を付けて協力する。
import {
  EditBufferRenderable,
  MarkdownRenderable,
  SelectRenderable,
  TextBufferRenderable,
  TextTableRenderable,
  TextareaRenderable,
  type Renderable,
} from '@opentui/core';
import {
  hardWrap,
  type ScreenReaderOutputWriter,
} from './a11y-screen-reader.js';
import { markdownToPlainText } from './a11y-plain-text.js';
import { cpLen } from '../utils/textUtils.js';
import { getCurrentLanguage, t } from '../../i18n/index.js';

// 【補足】会話履歴項目の種別（kind）のうち、翻訳済みの役割ラベル（t(kind)）を持つもの。
// 読み上げ時に「user: ...」「assistant: ...」のような接頭辞に使う。
const HISTORY_ROLE_LABELS = new Set([
  'user',
  'assistant',
  'thinking',
  'tool',
  'task',
  'image',
  'compaction',
  'info',
  'error',
  'warning',
  'retry',
  'stop-hook',
  'away-recap',
  'user-shell',
  'advisor',
  'arena-agent',
  'arena-session',
  'goal',
]);

// 【補足】読み上げ単位の 1 行。owner はその行を生んだ画面部品で、重複排除のキーに使う。
interface ControlRow {
  owner: Renderable;
  text: string;
}

// 【補足】入力行の表示テキストを子孫から再帰的に集める。パスワードなどの保護入力は中身を読まずに
// 「Protected input」とし、入力欄の装飾記号（glyph）は無視する。
function inputLineText(node: Renderable): string {
  if (!node.visible || node.isDestroyed) return '';
  if (node.id === 'screen-reader-protected-input') return t('Protected input');
  if (node.id === 'screen-reader-input-glyph') return '';
  if (node instanceof TextBufferRenderable) return node.plainText;
  return node.getChildren().map(inputLineText).join('');
}

// 【補足】入力行の中から id が `screen-reader-caret-(active|inactive)-<位置>` の部品を探し、
// 正規表現のマッチ結果（[1]=フォーカス状態, [2]=カーソル位置）を返す。保護入力では位置を漏らさないため null。
function inputCaret(node: Renderable): RegExpExecArray | null {
  if (
    !node.visible ||
    node.isDestroyed ||
    node.id === 'screen-reader-protected-input'
  )
    return null;
  const own = /^screen-reader-caret-(active|inactive)-(\d+)$/.exec(
    node.id ?? '',
  );
  if (own) return own;
  for (const child of node.getChildren()) {
    const found = inputCaret(child);
    if (found) return found;
  }
  return null;
}

// 【補足】部品の種類（instanceof）と id に応じて読み上げテキストを組み立てる中核関数。主な分岐:
//   - screen-reader-history: 履歴本体は publishHistory が扱うので、ここでは操作ヘルプだけ読む
//   - screen-reader-live-preview: プレビュー全体を 1 行（1 owner）として扱う
//   - 入力行 / 編集バッファ（EditBufferRenderable）: 値・プレースホルダー・カーソル位置
//   - Markdown / テキスト / セレクト / テーブル: それぞれの内容をプレーンテキスト化
//   - それ以外の入れ物: 子を再帰的に読む（selected/unselected の行は 1 行にまとめる）
// 最後に、トグルや選択状態を表す id に応じて「Selected ...」「Toggle on: ...」等の接頭辞を付ける。
/** Reads public semantic values, never the painted cell buffer or colors. （公開されている意味的な値を読む。描画済みのセルバッファや色は決して読まない） */
function controlRows(node: Renderable): ControlRow[] {
  if (!node.visible || node.isDestroyed) return [];
  if (node.id === 'screen-reader-history') {
    // Items and the range are published from the model on every change; only
    // the invariant navigation help rides the per-owner dedupe, so it is
    // spoken once instead of once per window change.
    // 履歴項目と表示範囲は、変更のたびにモデルから公開される（publishHistory が扱う）。
    // 部品ごとの重複排除に乗せるのは不変のナビゲーションヘルプだけで、
    // 表示窓が変わるたびではなく 1 回だけ読み上げられるようにする。
    const help = node.findDescendantById('screen-reader-history-help');
    return help ? controlRows(help) : [];
  }
  if (node.id === 'screen-reader-live-preview') {
    // One row owned by the tagged box, so the whole preview rides the replace
    // lane: the picker mounts a fresh subtree per Space press, and per-row
    // owners would append a conversation to the scrollback on every peek.
    // Each part keeps only the rows it paints. The writer erases just the
    // lines it wrote last, so a block taller than the pane scrolls its head
    // into the scrollback, where no erase reaches; the parts' laid-out heights
    // sum to the pane's, and none is wider than the terminal the writer wraps
    // at, so the joined block stays inside what one erase can clear.
    //
    // 日本語
    // タグ付けされた box が所有する 1 行にまとめ、プレビュー全体を「置き換え」レーン（動的領域）に乗せる。
    // ピッカーは Space を押すたびに新しい部分木をマウントするので、行ごとに所有者を分けると、
    // 覗くたびに会話がスクロールバックへ追記されてしまう。
    // 各パーツは自分が描画している行だけを残す。ライターは最後に書いた行だけを消すので、ペインより
    // 背の高いブロックは先頭がスクロールバックへ流れ、そこはもう消せない。各パーツのレイアウト上の高さの
    // 合計はペインの高さに等しく、どれもライターが折り返す端末幅より広くないので、
    // 連結したブロックは 1 回の消去で消せる範囲に収まる。
    const value = node
      .getChildren()
      .map((child) => {
        const text = controlRows(child)
          .map((row) => row.text)
          .join('\n');
        return hardWrap(text, child.width)
          .split('\n')
          .slice(0, child.height)
          .join('\n');
      })
      .filter((part) => part.trim() !== '')
      .join('\n');
    return value.trim() ? [{ owner: node, text: value }] : [];
  }
  if (node.id === 'screen-reader-protected-input')
    return [{ owner: node, text: t('Protected input') }];
  if (
    node.id === 'screen-reader-input-line' ||
    node.id === 'screen-reader-input-line-placeholder'
  ) {
    const caret = inputCaret(node);
    const focus = caret
      ? caret[1] === 'active'
        ? `${t('Focused input. Cursor: {{position}}', { position: caret[2] })}\n`
        : `${t('Unfocused input.')}\n`
      : '';
    const value = inputLineText(node);
    return [
      {
        owner: node,
        text:
          focus +
          (node.id === 'screen-reader-input-line-placeholder'
            ? t('Placeholder: {{value}}', { value })
            : value),
      },
    ];
  }
  // 【補足】ここからは部品の型ごとの読み取り。instanceof は Java と同様に実行時のクラス判定で、
  // TypeScript ではそのブロック内で node の型が絞り込まれる（型ガード）。
  let text: string;
  if (node instanceof EditBufferRenderable) {
    const value = node.plainText;
    const placeholder =
      !value && node instanceof TextareaRenderable ? node.placeholder : null;
    const hint =
      typeof placeholder === 'string'
        ? placeholder
        : placeholder?.chunks.map((chunk) => chunk.text).join('');
    const label =
      node.id === 'screen-reader-prompt'
        ? node.focused
          ? 'Focused Prompt: {{value}}'
          : 'Prompt: {{value}}'
        : node.focused
          ? 'Focused Input: {{value}}'
          : 'Input: {{value}}';
    text = t(label, { value });
    if (!value && hint)
      text += `\n${t('Placeholder: {{value}}', { value: hint })}`;
    if (node.focused)
      text += `\n${t('Cursor: {{position}}', {
        position: String(cpLen(node.getTextRange(0, node.cursorOffset))),
      })}`;
  } else if (node instanceof MarkdownRenderable) {
    text = markdownToPlainText(node.content);
  } else if (node instanceof TextBufferRenderable) {
    text = node.plainText;
  } else if (node instanceof SelectRenderable) {
    text = node.options
      .map((option, index) =>
        index === node.getSelectedIndex()
          ? t('Selected {{value}}', {
              value: `${index + 1}. ${option.name}${option.description ? `: ${option.description}` : ''}`,
            })
          : `${index + 1}. ${option.name}${option.description ? `: ${option.description}` : ''}`,
      )
      .join('\n');
  } else if (node instanceof TextTableRenderable) {
    text = node.content
      .map((row) =>
        row
          .map((cell) => cell?.map((chunk) => chunk.text).join('') ?? '')
          .join('\t'),
      )
      .join('\n');
  } else {
    const rows = node.getChildren().flatMap(controlRows);
    if (
      !node.id?.startsWith('screen-reader-selected-') &&
      !node.id?.startsWith('screen-reader-unselected-')
    )
      return rows;
    text = rows.map((row) => row.text).join('\n');
  }
  const toggle =
    /^screen-reader-auth-toggle-(focused|unfocused)-(on|off)$/.exec(
      node.id ?? '',
    );
  if (toggle)
    text = t(
      toggle[1] === 'focused'
        ? toggle[2] === 'on'
          ? 'Focused Toggle on: {{value}}'
          : 'Focused Toggle off: {{value}}'
        : toggle[2] === 'on'
          ? 'Toggle on: {{value}}'
          : 'Toggle off: {{value}}',
      {
        value: text
          .trim()
          .replace(/^[›❯▸]\s*/, '')
          .replace(/^[◉○]\uFE0E?\s*/, ''),
      },
    );
  const selected = node.id?.startsWith('screen-reader-selected-');
  if (selected || node.id?.startsWith('screen-reader-unselected-')) {
    text = text.trim().replace(/\s*\n\s*/g, ' ');
    if (
      node.id === 'screen-reader-selected-question-tab' ||
      node.id === 'screen-reader-selected-submit-tab'
    ) {
      text = text.replace(/^▸\s+/, '');
    } else if (
      node.id === 'screen-reader-selected-attachment' ||
      node.id === 'screen-reader-unselected-attachment'
    ) {
      text = text.replace(/^(?:>|📎)\s+/, '');
    } else if (
      selected &&
      !node.id?.includes('tab') &&
      !node.id?.endsWith('category')
    ) {
      text = text.replace(/^[›❯▸>]\s+/, '');
    }
    if (
      node.id === 'screen-reader-selected-option-disabled' ||
      node.id === 'screen-reader-unselected-option-disabled'
    )
      text = t('Disabled {{value}}', { value: text });
    if (selected) text = t('Selected {{value}}', { value: text });
  }
  return text.trim() ? [{ owner: node, text }] : [];
}

// 【補足】部品（とその子孫）の読み上げテキストを改行区切りの 1 文字列で返す。
export function readScreenReaderControls(node: Renderable): string {
  return controlRows(node)
    .map((row) => row.text)
    .join('\n');
}

/**
 * A settled row's own id survives the remount a dialog or a parked tool call
 * causes, so an unchanged value is not appended again. Only the footer and
 * loading ids qualify: each names exactly one row. Keying on any other id
 * would either lose the de-selection suppression below (a selection id names
 * the cursor's state, not the row) or collapse rows that share one state id
 * (every modality toggle in the same state carries the same auth toggle id).
 *
 * 日本語
 * 確定済みの行自身の id は、ダイアログや保留中のツール呼び出しが引き起こす再マウントをまたいで
 * 生き残るので、値が変わっていなければ再び追記されない。この扱いの対象はフッターと読み込み中の id だけで、
 * それぞれちょうど 1 つの行を指す。それ以外の id をキーにすると、下の「選択解除時の抑止」が効かなくなる
 * （選択の id はカーソルの状態を表し、行そのものではない）か、同じ状態 id を共有する行がまとめて
 * 1 つに潰れてしまう（同じ状態にあるモダリティのトグルはすべて同じ auth トグル id を持つ）。
 *
 * 【補足】戻り値は重複排除マップのキー。上記の id なら文字列、それ以外は部品オブジェクトそのもの。
 */
function controlKey(owner: Renderable): Renderable | string {
  const id = owner.id;
  return id &&
    (id.startsWith('screen-reader-footer-') || id === 'screen-reader-loading')
    ? id
    : owner;
}

// 【補足】読み上げ対象の会話履歴項目に必要な最小限の情報（live-session-model の項目から渡される）。
// streaming/done は「まだ確定していない」項目を読み上げ対象から外すために使う。
interface HistoryOwnerItem {
  kind: string;
  id: string;
  renderId?: string;
  streaming?: boolean;
  done?: boolean;
}

// 【補足】履歴項目の一意キー（例: "assistant:42"、ツールは renderId 付きで "tool:7:r1"）。
// 画面部品の id `screen-reader-item-<key>` と対応している。
function historyKey(item: HistoryOwnerItem): string {
  return `${item.kind}:${item.id}${item.kind === 'tool' && item.renderId ? `:${item.renderId}` : ''}`;
}

// 【補足】状態:
//   - owner: 現在の会話（セッション）を表すオブジェクト。変われば全状態をリセット
//   - history: 履歴項目キー → 最後に読み上げたテキスト
//   - controls: 画面部品（またはキー文字列）→ 最後に読み上げたテキスト
//   - pending: 変化を検出したが、次フレームでも同じなら読み上げる「保留中」のテキスト
//   - reseed: 同じ会話の再投影（終了時サマリー等）で、既読行を再読み上げしないモード
//   - dialogOpen / historyWindow / items / language: 前フレームの状態（変化検出用）
export class ScreenReaderPresentation {
  private owner: object | undefined;
  private history = new Map<string, string>();
  private controls = new Map<Renderable | string, string>();
  private pending = new Map<Renderable | string, string>();
  private reseed = false;
  private dialogOpen = false;
  private historyWindow = '';
  private items: readonly HistoryOwnerItem[] = [];
  private language: string | undefined;

  constructor(private readonly writer: ScreenReaderOutputWriter) {}

  // 日本語（下の JSDoc の訳）: `reseed` は同じ会話の再投影（終了時のサマリー）を引き渡す。
  // その新しい項目 id で既に読み上げた行を再生してはならないので、publishHistory が読み上げ済みテキストで
  // 照合し終えるまで、古いキーの刈り込み（prune）を待つ。
  // 【補足】setHistory は会話履歴が更新されるたびに呼ばれる。owner が変わった（別セッションに切り替わった）
  // ときは重複排除の状態（history/controls/pending 等）をリセットし、同じセッションで履歴が空になったら
  // 「Conversation cleared.」を読み上げる。
  /** `reseed` hands over a re-projection of the same conversation (the quit
   *  summary): its fresh item ids must not replay rows already spoken, so the
   *  prune waits until publishHistory has matched them by spoken text. */
  setHistory(
    owner: object,
    items: readonly HistoryOwnerItem[],
    reseed = false,
  ): void {
    if (this.owner !== owner) {
      this.owner = owner;
      this.history.clear();
      this.controls.clear();
      this.pending.clear();
      this.dialogOpen = false;
      this.historyWindow = '';
    } else if (!items.length && this.history.size > 0) {
      // Only the session the reader is still on can be cleared: opening a
      // different, empty session says nothing about the one just left.
      // 「消去された」と言えるのは、読み手がまだいるセッションだけである。
      // 別の空のセッションを開いたことは、直前に離れたセッションについて何も意味しない。
      this.writer.appendStatic(t('Conversation cleared.'));
    }
    if (!items.length) this.historyWindow = '';
    this.items = items;
    this.reseed = reseed;
    if (!reseed) this.pruneHistory();
  }

  // 【補足】現在の項目一覧に存在しないキーを history から削除する（メモリと誤った重複排除を防ぐ）。
  private pruneHistory(): void {
    const current = new Set(this.items.map((item) => historyKey(item)));
    for (const key of this.history.keys())
      if (!current.has(key)) this.history.delete(key);
  }

  // 日本語（下の JSDoc の訳）: `silent` は言語切り替えのために重複排除の状態を再設定する。
  // 再記録してよいのは既に読み上げた行だけである。このフレームで新たに届いた行を記録してしまうと、
  // 以後のどのフレームでもその行が抑止されてしまう。
  // 【補足】処理手順: (1) 表示範囲（何件目〜何件目）が変われば読み上げ、(2) id が screen-reader-item-* の
  // 部品を集め、(3) 各項目について未確定（ストリーミング中など）のものを飛ばし、テキストが前回と違えば
  // 読み上げる（2 回目以降は「Revision ...」として改訂を知らせる）。
  /** `silent` reseeds the dedupe state for a language switch. It may only
   *  re-record rows that were already spoken: recording a row that arrives on
   *  this frame would suppress it on every later frame too. */
  private publishHistory(root: Renderable, silent: boolean): void {
    if (!this.items.length) return;
    const historyRoot = root.findDescendantById('screen-reader-history');
    if (!historyRoot) return;
    const reseed = this.reseed;
    const range = historyRoot.findDescendantById(
      'screen-reader-history-window',
    );
    const rangeText = range ? readScreenReaderControls(range) : '';
    const quiet = silent || reseed;
    if (
      rangeText &&
      rangeText !== this.historyWindow &&
      (!quiet || this.historyWindow)
    ) {
      this.historyWindow = rangeText;
      if (!quiet) this.writer.appendStatic(rangeText);
    }
    const nodes = new Map<string, Renderable>();
    const collect = (node: Renderable): void => {
      if (node.id?.startsWith('screen-reader-item-')) nodes.set(node.id, node);
      else for (const child of node.getChildren()) collect(child);
    };
    collect(historyRoot);
    const spokenTexts = reseed ? new Set(this.history.values()) : undefined;
    for (const item of this.items) {
      const key = historyKey(item);
      if (
        (item.kind === 'assistant' && item.streaming === true) ||
        ((item.kind === 'thinking' || item.kind === 'tool') &&
          item.done === false) ||
        // `task` and `retry` cards are spliced out of the model when they
        // finish, so they have no settled form: speak them once and hold every
        // later progress tick or countdown redraw.
        // `task` と `retry` のカードは終了時にモデルから取り除かれるので、確定した形を持たない。
        // 一度だけ読み上げ、その後の進捗更新やカウントダウンの再描画はすべて保留する。
        ((item.kind === 'task' || item.kind === 'retry') &&
          this.history.has(key))
      )
        continue;
      const node = nodes.get(`screen-reader-item-${key}`);
      if (!node) continue;
      const body = readScreenReaderControls(node);
      const role = HISTORY_ROLE_LABELS.has(item.kind)
        ? t(item.kind)
        : item.kind;
      const text = body ? t('{{role}}: {{value}}', { role, value: body }) : '';
      const previous = this.history.get(key) ?? '';
      if (text === previous) continue;
      if (silent && !this.history.has(key)) continue;
      if (spokenTexts?.has(text)) {
        this.history.set(key, text);
        continue;
      }
      this.history.set(key, text);
      if (!silent)
        this.writer.appendStatic(
          previous ? t('Revision {{value}}', { value: text }) : text,
        );
    }
    if (reseed) {
      this.reseed = false;
      this.pruneHistory();
    }
  }

  /** Erases the dynamic block once no frame can repaint it. （もう再描画するフレームが無くなった時点で動的ブロックを消去する） */
  dispose(): void {
    this.writer.clearDynamic();
  }

  // 【補足】レンダラーの 'frame' イベント（1 フレーム描画するたびに発火）を購読し、毎フレーム画面を読み取って
  // 差分だけを読み上げる。戻り値は購読解除関数（呼び出し側がアンマウント時に呼ぶ）。
  // renderer 引数は on/off だけを持つ構造的な型（ダックタイピング）で、テストでは簡易オブジェクトを渡せる。
  observeFrames(
    renderer: {
      on(event: 'frame', listener: () => void): unknown;
      off(event: 'frame', listener: () => void): unknown;
    },
    controls: () => Renderable | null,
  ): () => void {
    let active = true;
    const onFrame = () => {
      if (!active) return;
      // Every stored string is localized, so a live language switch recomposes
      // all of them at once. The frame that sees it reseeds the dedupe state
      // instead of replaying the conversation into the append-only scrollback.
      // 保存しているすべての文字列はローカライズ済みなので、言語を実行中に切り替えると全部が一斉に作り直される。
      // それを検出したフレームは、追記専用のスクロールバックに会話を再生する代わりに、重複排除の状態を作り直す。
      const language = getCurrentLanguage();
      const silent = this.language !== undefined && language !== this.language;
      this.language = language;
      const root = controls();
      if (root) this.publishHistory(root, silent);
      const dialogOpen = Boolean(
        root?.findDescendantById('screen-reader-dialog'),
      );
      if (dialogOpen && !this.dialogOpen) this.writer.appendStatic(t('Dialog'));
      if (!dialogOpen && this.dialogOpen) {
        const prompt = root?.findDescendantById('screen-reader-prompt');
        this.writer.appendStatic(
          prompt instanceof EditBufferRenderable && prompt.focused
            ? t('Dialog closed. Focus: prompt.')
            : t('Dialog closed.'),
        );
      }
      this.dialogOpen = dialogOpen;
      const current = new Map<Renderable | string, string>();
      // The shell unmounts the whole footer behind a dialog or the completion
      // menu, so its rows keep their entry across that gap instead of being
      // re-spoken when they return. Rows whose own appearance is the event —
      // loading, the armed-quit warning, the queue badge — are left out: each
      // must speak again when it returns, even with identical text.
      // シェルはダイアログや補完メニューの背後でフッター全体をアンマウントするので、フッターの行は
      // その空白期間をまたいで記録を保持し、戻ってきたときに再読み上げされないようにする。
      // 出現そのものがイベントである行（読み込み中、終了確認の警告、キューのバッジ）は除外する。
      // これらは戻ってきたら、同じテキストでも再び読み上げなければならない。
      for (const [key, text] of this.controls)
        if (
          typeof key === 'string' &&
          key.startsWith('screen-reader-footer-') &&
          key !== 'screen-reader-footer-exit' &&
          key !== 'screen-reader-footer-queue'
        )
          current.set(key, text);
      const pending = new Map<Renderable | string, string>();
      const live: string[] = [];
      for (const row of root ? controlRows(root) : []) {
        const key = controlKey(row.owner);
        // Editable values and repeat-driven readouts are ink's dynamic block:
        // they replace their own lines in place, so neither a keystroke nor a
        // refresh tick appends another copy to the permanent scrollback.
        // 編集可能な値と、繰り返し更新される表示は ink の動的ブロックに相当する。
        // それらは自分の行をその場で置き換えるので、キー入力でも更新タイマーでも、
        // 恒久的なスクロールバックに新しいコピーが追記されることはない。
        if (
          row.owner instanceof EditBufferRenderable ||
          row.owner.id?.startsWith('screen-reader-input-line') ||
          row.owner.id?.startsWith('screen-reader-live-')
        ) {
          live.push(row.text);
          continue;
        }
        const previous = this.controls.get(key);
        if (silent) {
          if (previous !== undefined) current.set(key, row.text);
          continue;
        }
        if (row.text === previous) {
          current.set(key, row.text);
          continue;
        }
        if (previous === undefined) {
          current.set(key, row.text);
          this.writer.appendStatic(row.text);
          continue;
        }
        // A readout that changes every refresh tick (a clock, a spinner) never
        // settles, so it never reaches the append-only scrollback; a genuine
        // change speaks once the next frame repeats it.
        // 更新のたびに変わる表示（時計、スピナー）は落ち着くことがないので、追記専用のスクロールバックには
        // 決して届かない。本当の変化は、次のフレームでも同じ値が繰り返されたときに一度だけ読み上げる。
        // 【補足】つまり「2 フレーム連続で同じ新しい値」になって初めて読み上げる（デバウンスの一種）。
        // 選択状態だけが外れた（前回が "Selected X" で今回が "X"）場合は読み上げない。
        if (this.pending.get(key) === row.text) {
          current.set(key, row.text);
          if (previous !== t('Selected {{value}}', { value: row.text }))
            this.writer.appendStatic(row.text);
        } else {
          pending.set(key, row.text);
          current.set(key, previous);
        }
      }
      this.controls = current;
      this.pending = pending;
      this.writer.updateDynamic(live.join('\n'));
    };
    renderer.on('frame', onFrame);
    return () => {
      active = false;
      renderer.off('frame', onFrame);
    };
  }
}
