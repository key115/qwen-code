/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import createDOMPurify from 'dompurify';
import type { InputValues, UiEvent, UiPatch } from './runtime-contract.js';

// 【補足】このファイルの役割: 生成された HTML/CSS を表示する iframe（「描画面」）を管理する ViewSurface。
// - スクリプトを実行しない iframe（sandbox="allow-same-origin" のみ＋CSP の script-src 'none'）に、
//   DOMPurify（HTML サニタイザー）で許可タグ/属性だけに絞った HTML を描画する
// - 要素数・入力数・ID 規則・入力値長などの上限を検証する（../check.ts の readMarkup() はこのルールの近似版）
// - iframe 内の input/change/click を UiEvent に変換して onEvent で ViewController（controller.ts）へ渡す
// - Worker が返したパッチを、まず複製した DOM で試し適用して検証し、問題なければ本物に適用する（apply()）
// - 内容の高さに合わせて iframe の高さを調整する（fit()）
// 生成 JS はこの iframe 内では一切動かない（Worker 内の QuickJS で動く）。ここはあくまで表示と入力の受け口。

// 【補足】上限値: 要素 512 個、入力コントロール 64 個、入力スナップショット 16,000 バイト、HTML 断片 16,000 文字。
// TAGS / ATTRS は DOMPurify に渡す許可リスト（ホワイトリスト）。リンク・フォーム・画像・script・イベント属性などは含まれない。
const MAX_NODES = 512;
const MAX_INPUTS = 64;
const MAX_INPUT_BYTES = 16_000;
const MAX_MARKUP = 16_000;
const ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const TAGS = (
  'div span p h1 h2 h3 h4 h5 h6 section article header footer main aside ' +
  'fieldset legend label button input select option optgroup textarea output ' +
  'meter progress table thead tbody tfoot tr th td caption colgroup col ' +
  'ul ol li dl dt dd blockquote pre code strong em small b i u s sub sup br hr ' +
  'details summary svg g line rect circle ellipse path polygon polyline text tspan title desc'
).split(' ');
const ATTRS = (
  'id class style title role tabindex aria-label aria-labelledby aria-describedby ' +
  'aria-live aria-hidden aria-expanded for type value checked selected disabled ' +
  'min max step placeholder maxlength rows cols multiple name size open ' +
  'low high optimum colspan rowspan scope start reversed ' +
  'viewBox width height x y x1 x2 y1 y2 cx cy r rx ry d points fill stroke ' +
  'stroke-width stroke-linecap stroke-linejoin stroke-dasharray opacity ' +
  'fill-opacity stroke-opacity transform text-anchor dominant-baseline preserveAspectRatio'
).split(' ');
const INPUT_TYPES = new Set(['text', 'number', 'range', 'checkbox', 'radio']);
// Base styles for generated markup. Colors, fonts and radii come from the
// host's standard MCP App style variables when present, so ordinary elements
// match the host theme without generated CSS choosing colors.
//
// 日本語
// 生成マークアップ用の基本スタイル。色・フォント・角丸は、ホストが提供する標準の MCP App スタイル変数が
// あればそれを使う。そのため生成 CSS が色を指定しなくても、通常の要素がホストのテーマ（ライト/ダーク）に合う。
// 【補足】var(--color-text-primary, CanvasText) のように、ホスト変数が無いときのフォールバックを第 2 引数に持つ。
// .panel / .grid / .stat / .num / .muted / .danger はモデルが使えるレイアウト用クラス（skills/generated-ui/SKILL.md で案内している）。
export const VIEW_BASE_STYLE = [
  ':root{color-scheme:light dark;' +
    '--gu-text:var(--color-text-primary,CanvasText);' +
    '--gu-muted:var(--color-text-secondary,GrayText);' +
    '--gu-surface:var(--color-background-secondary,color-mix(in srgb,CanvasText 6%,Canvas));' +
    '--gu-border:var(--color-border-primary,color-mix(in srgb,CanvasText 18%,transparent));' +
    '--gu-accent:var(--color-ring-primary,AccentColor);' +
    '--gu-danger:var(--color-text-danger,#d92d20);' +
    '--gu-radius:var(--border-radius-md,6px)}',
  'html{background:transparent;color:var(--gu-text)}',
  'body{margin:12px;display:flow-root;font:14px/1.5 var(--font-sans,system-ui,sans-serif);overflow-wrap:anywhere}',
  '*{box-sizing:border-box}',
  'h1,h2,h3,h4{margin:0 0 8px;line-height:1.3}h1{font-size:20px}h2{font-size:17px}h3,h4{font-size:15px}',
  'p{margin:0 0 8px}',
  'label{display:block;margin:10px 0 4px;color:var(--gu-muted);font-size:13px}',
  'label:has(input[type=checkbox],input[type=radio]){display:flex;align-items:center;gap:6px;color:var(--gu-text);font-size:14px}',
  'input,select,textarea,button{font:inherit;color:inherit;max-width:100%}',
  'input:not([type=checkbox]):not([type=radio]):not([type=range]),select,textarea{padding:6px 8px;border:1px solid var(--gu-border);border-radius:var(--gu-radius);background:var(--gu-surface)}',
  'input[type=range]{width:100%}',
  'input[type=range],input[type=checkbox],input[type=radio]{accent-color:var(--gu-accent)}',
  'button{padding:6px 12px;border:1px solid var(--gu-border);border-radius:var(--gu-radius);background:var(--gu-surface);cursor:pointer}',
  'table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}',
  'th,td{padding:6px 8px;border-bottom:1px solid var(--gu-border);text-align:left}',
  'th{color:var(--gu-muted);font-size:13px;font-weight:600}',
  '.num{text-align:right;font-variant-numeric:tabular-nums}',
  'output{font-variant-numeric:tabular-nums;font-weight:600}',
  '.muted{color:var(--gu-muted)}.danger{color:var(--gu-danger)}',
  '.panel{padding:12px;border:1px solid var(--gu-border);border-radius:calc(var(--gu-radius) + 2px);background:var(--gu-surface)}',
  '.grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(min(180px,100%),1fr))}',
  '.stat{font-size:22px;font-weight:600;font-variant-numeric:tabular-nums}',
  'pre{white-space:pre-wrap}svg{max-width:100%;height:auto}',
].join('');

// 【補足】iframe の srcdoc に入れる空の HTML。meta の CSP で、スクリプト・外部リソース・フォーム送信・
// 埋め込み・子フレームをすべて禁止し、インラインの style だけを許す（&#39; は単一引用符のエスケープ）。
const FRAME_DOCUMENT =
  '<!doctype html><html><head><meta charset="utf-8">' +
  '<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; ' +
  'script-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;; ' +
  'form-action &#39;none&#39;; base-uri &#39;none&#39;; object-src &#39;none&#39;; frame-src &#39;none&#39;">' +
  `<style>${VIEW_BASE_STYLE}</style></head><body></body></html>`;

// The view grows with its content, so the card scrolls with the page instead
// of nesting a scroll area; the bound only stops runaway layouts.
//
// 日本語
// ビューは内容に合わせて伸びるので、カードの中に入れ子のスクロール領域を作らず、ページと一緒にスクロールする。
// 上限は暴走したレイアウトを止めるためだけのもの（高さは 80〜3600 px の範囲）。
export const MIN_VIEW_HEIGHT = 80;
export const MAX_VIEW_HEIGHT = 3600;

// Only standard style variables with plain values reach the view document.
// （ビュー文書に渡すのは、単純な値を持つ標準スタイル変数（--color-* / --font-* / --border-radius-*）だけ。
//  値に ; { } < > \ を含むものは CSS インジェクションの恐れがあるので除外する）
const STYLE_VARIABLE = /^--(color|font|border-radius)-[a-z0-9-]+$/;
const STYLE_VALUE = /^[^;{}<>\\]*$/;

// 【補足】ホストから受け取るテーマ情報（main.ts の syncHostContext() が setHostStyle() で渡す）。
export interface HostStyle {
  theme?: 'light' | 'dark';
  variables?: Record<string, string | undefined>;
}

type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

// 【補足】apply() の結果。applied = 適用した、superseded = ユーザーの新しい入力を上書きするので丸ごと破棄した、
// stopped = 既に停止済みで何もしなかった。inputs は結果後の入力スナップショット。
export type ApplyOutcome =
  | { kind: 'applied'; inputs: InputValues }
  | { kind: 'superseded'; inputs: InputValues }
  | { kind: 'stopped' };

export class ViewSurface {
  private readonly purify;
  private content?: Document;
  private cleanup?: () => void;
  private cancelMount?: () => void;
  private stopped = false;
  private hostStyle: HostStyle = {};
  private fittedWidth = 0;

  // 【補足】DOMPurify は iframe の親ウィンドウ（App 側の window）を使って初期化する。
  // onEvent はユーザー操作の通知先、onError は入力上限超過などの失敗通知先（いずれも main.ts が controller に繋ぐ）。
  constructor(
    private readonly frame: HTMLIFrameElement,
    private readonly onEvent: (event: UiEvent) => void,
    private readonly onError: (message: string) => void,
  ) {
    this.purify = createDOMPurify(frame.ownerDocument.defaultView!);
  }

  // 【補足】iframe を準備して HTML/CSS を描画し、初期入力値を返す。
  // srcdoc を設定すると非同期に読み込まれるので、onload で attach() を実行して Promise を resolve する。
  // 読み込み前に stop() されたら cancelMount で reject する。
  mount(html: string, css: string): Promise<InputValues> {
    this.frame.setAttribute('sandbox', 'allow-same-origin');
    this.frame.referrerPolicy = 'no-referrer';
    return new Promise((resolve, reject) => {
      this.cancelMount = () => reject(new Error('View stopped.'));
      this.frame.onload = () => {
        if (this.stopped) return;
        try {
          const doc = this.frame.contentDocument;
          if (!doc) throw new Error('This browser cannot display the view.');
          this.attach(doc, html, css);
          this.cancelMount = undefined;
          resolve(this.inputs());
        } catch (error) {
          this.cancelMount = undefined;
          reject(error);
        }
      };
      this.frame.srcdoc = FRAME_DOCUMENT;
    });
  }

  /** Applies the host theme now and to any document mounted later. （ホストのテーマを今すぐ、および後でマウントされる文書にも適用する） */
  setHostStyle(style: HostStyle): void {
    this.hostStyle = style;
    if (this.content) this.applyHostStyle(this.content);
  }

  // 【補足】iframe 文書のルート要素に color-scheme とホストの CSS 変数を設定する。
  // 既存の "--" で始まる変数をいったん全部消してから、STYLE_VARIABLE/STYLE_VALUE の検査を通った変数だけを入れ直す。
  private applyHostStyle(doc: Document): void {
    const root = doc.documentElement;
    const { theme, variables = {} } = this.hostStyle;
    root.style.colorScheme =
      theme === 'light' || theme === 'dark' ? theme : 'light dark';
    for (const name of Array.from(root.style)) {
      if (name.startsWith('--')) root.style.removeProperty(name);
    }
    for (const [name, value] of Object.entries(variables)) {
      if (
        typeof value === 'string' &&
        STYLE_VARIABLE.test(name) &&
        value.length <= 200 &&
        STYLE_VALUE.test(value)
      ) {
        root.style.setProperty(name, value);
      }
    }
  }

  // 【補足】文書に生成 CSS と（サニタイズ・検証済みの）HTML を入れ、高さ調整と各種イベントリスナーを設定する。
  // イベントは body に 1 つずつ（input/change/click）リスナーを置くイベント委譲で受け、発生元から最も近い
  // ID 付き要素（click は ID 付き button を優先）を探して UiEvent に変換する。
  // cleanup には後で外すための処理を保存しておく（stop() や再 attach 時に呼ぶ）。
  attach(doc: Document, html: string, css: string): void {
    this.cleanup?.();
    this.content = doc;
    this.applyHostStyle(doc);
    const style = doc.createElement('style');
    style.textContent = css;
    doc.head.append(style);
    doc.body.replaceChildren(this.markup(html));
    this.validate(doc.body);
    this.fit();
    // Content reflows with width, never with the height fit() writes, so a
    // resize that keeps the width is the frame's own and needs no refit.
    //
    // 日本語
    // 内容は幅に応じて折り返しが変わるが、fit() が書き込む高さでは変わらない。したがって幅が変わらない resize は
    // fit() 自身が起こしたものであり、再調整は不要（無限ループ防止）。
    // 【補足】toggle（<details> の開閉）では高さが変わるので再調整する。
    const resize = () => {
      if (this.frame.clientWidth !== this.fittedWidth) this.fit();
    };
    const refit = () => this.fit();
    doc.defaultView?.addEventListener('resize', resize);
    doc.body.addEventListener('toggle', refit, true);
    const listener = (event: Event) => {
      if (this.stopped) return;
      try {
        const target = event.target as Element | null;
        if (!target || target.nodeType !== 1) return;
        const control =
          (event.type === 'click' ? target.closest('button[id]') : null) ??
          target.closest('[id]');
        if (!control?.id || !doc.body.contains(control)) return;
        const inputs = this.inputs();
        const input = inputs[control.id];
        this.onEvent({
          id: control.id,
          type: event.type as UiEvent['type'],
          value: input?.value ?? '',
          checked: input?.checked ?? false,
        });
      } catch {
        this.onError('The view exceeded its input limit.');
      }
    };
    for (const type of ['input', 'change', 'click']) {
      doc.body.addEventListener(type, listener);
    }
    this.cleanup = () => {
      for (const type of ['input', 'change', 'click']) {
        doc.body.removeEventListener(type, listener);
      }
      doc.defaultView?.removeEventListener('resize', resize);
      doc.body.removeEventListener('toggle', refit, true);
    };
  }

  // 【補足】HTML 文字列を DOMPurify で許可リストに従って無害化し、DocumentFragment（DOM 断片）として返す。
  // 初回描画と ui.html パッチの両方で使う。
  private markup(html: string): DocumentFragment {
    if (html.length > MAX_MARKUP)
      throw new Error('Generated markup is too large.');
    const fragment = this.purify.sanitize(html, {
      // Keep the parser root: stripping it clones radios into their own group
      // and clears the original checked state in Chromium. Only children return.
      // （パーサーのルートである body は残す。外すと Chromium ではラジオボタンが複製されて別グループになり、
      //   元の checked 状態が消えてしまう。返るのは子要素だけ）
      ALLOWED_TAGS: ['body', ...TAGS],
      ALLOWED_ATTR: ATTRS,
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
      // Preserve IDs such as "reset". Forms/named-document elements are excluded;
      // the trusted renderer uses explicit references, never named window globals.
      // （"reset" のような ID を保持する。SANITIZE_DOM は DOM Clobbering（ID 名で window/document のプロパティを
      //   上書きする攻撃）対策で ID を削るが、form などはそもそも許可していないし、この描画コードは
      //   名前付きのグローバル参照を使わず明示的な参照だけを使うので、無効にしても安全）
      SANITIZE_DOM: false,
      RETURN_DOM_FRAGMENT: true,
    });
    if (fragment.querySelectorAll('*').length > MAX_NODES)
      throw new Error('The view contains too many elements.');
    return fragment;
  }

  // 【補足】描画後（およびパッチ 1 件ごと）の DOM を検証する: 要素数・ID の規則と一意性・入力数・
  // 入力の ID 必須・input type の制限・複数選択 select の禁止・maxlength の上限 2048・option 値の長さ。
  // 最後に readInputs() を呼んで、入力スナップショットのサイズ上限も確認する。
  private validate(body: HTMLElement): void {
    if (body.querySelectorAll('*').length > MAX_NODES)
      throw new Error('The view contains too many elements.');
    const ids = new Set<string>();
    for (const element of body.querySelectorAll('[id]')) {
      if (!ID.test(element.id) || ids.has(element.id))
        throw new Error('Use unique element IDs starting with a letter.');
      ids.add(element.id);
    }
    const controls = body.querySelectorAll<Control>('input,select,textarea');
    if (controls.length > MAX_INPUTS)
      throw new Error('The view contains too many inputs.');
    for (const control of controls) {
      if (!control.id) throw new Error('Every input needs a unique ID.');
      if (
        control.tagName === 'INPUT' &&
        !INPUT_TYPES.has((control as HTMLInputElement).type)
      ) {
        throw new Error('This input type is not supported.');
      }
      if (
        control.tagName === 'SELECT' &&
        (control as HTMLSelectElement).multiple
      ) {
        // An input snapshot carries one value per control, so a multi-select's
        // state cannot be represented.
        // （入力スナップショットはコントロールごとに 1 つの値しか持てないので、複数選択の状態は表現できない）
        throw new Error('This input type is not supported.');
      }
      if (control.tagName === 'INPUT' || control.tagName === 'TEXTAREA') {
        const field = control as HTMLInputElement | HTMLTextAreaElement;
        // Bound typing without raising a smaller declared maxlength.
        // （入力できる文字数を制限する。ただし、より小さい maxlength が宣言されていればそれを引き上げない）
        if (field.maxLength < 0 || field.maxLength > 2048)
          field.maxLength = 2048;
      }
    }
    for (const option of body.querySelectorAll('option')) {
      if (option.value.length > 2048)
        throw new Error('An input value is too long.');
    }
    this.readInputs(body);
  }

  // 【補足】現在表示中の全入力コントロールの値を読み取る（controller.ts から頻繁に呼ばれる）。
  inputs(): InputValues {
    return this.readInputs(this.content!.body);
  }

  private readInputs(body: HTMLElement): InputValues {
    const inputs = Object.fromEntries(
      Array.from(
        body.querySelectorAll<Control>('input,select,textarea'),
        (control) => {
          if (control.value.length > 2048)
            throw new Error('An input value is too long.');
          return [
            control.id,
            {
              value: control.value,
              checked:
                control.tagName === 'INPUT' &&
                (control as HTMLInputElement).checked,
            },
          ];
        },
      ),
    );
    if (
      new TextEncoder().encode(JSON.stringify(inputs)).byteLength >
      MAX_INPUT_BYTES
    ) {
      throw new Error('The view exceeded its input limit.');
    }
    return inputs;
  }

  // 【補足】Worker が返したパッチ一式（1 ラウンド分）を適用する。controller.ts の Worker 応答処理から呼ばれる。手順:
  //   1. 件数・サイズの上限を確認
  //   2. 現在の body を複製（projected）し、別の空文書に入れて「試し適用」する。select の選択状態は複製で失われるので手動コピー
  //   3. 試し適用でエラーが出れば例外（本物の DOM は一切変わらない＝全か無か）
  //   4. inflightInputs（要求送信時の入力）があれば、ユーザーがその後に変えたコントロールを
  //      このラウンドが上書き・変更・削除するかを調べ、該当すれば派生表示も含めて丸ごと破棄（superseded）
  //   5. 問題なければ本物の body に同じパッチを適用し、高さを再調整
  // 例: ユーザーがスライダーを 10→20 に動かした直後に、10 を前提にした古い応答が ui.value でスライダーを 10 に戻そうとした場合、
  //     その応答はまるごと捨てられ、ユーザーの 20 が保たれる。
  apply(patches: UiPatch[], inflightInputs?: InputValues): ApplyOutcome {
    if (this.stopped) return { kind: 'stopped' };
    if (
      !Array.isArray(patches) ||
      patches.length > 64 ||
      new TextEncoder().encode(JSON.stringify(patches)).byteLength > 16_000
    ) {
      throw new Error('The view exceeded its output limit.');
    }
    const body = this.content!.body;
    const projected = body.cloneNode(true) as HTMLElement;
    // Radio groups normalize only in a document; keep that state isolated.
    // （ラジオボタンのグループ排他は文書内でしか働かないので、試し適用用の別文書に入れて本物と状態を分離する）
    const preview = body.ownerDocument.implementation.createHTMLDocument();
    preview.body.replaceWith(projected);
    // Input/textarea cloning preserves live state; option selection needs copying.
    // （input/textarea は複製しても現在の値が保たれるが、option の選択状態は手動でコピーする必要がある）
    for (const select of body.querySelectorAll('select')) {
      const copy = projected.querySelector<HTMLSelectElement>(
        `[id="${select.id}"]`,
      )!;
      for (let index = 0; index < select.options.length; index++) {
        copy.options[index].selected = select.options[index].selected;
      }
      if (select.selectedIndex === -1) copy.selectedIndex = -1;
    }
    // Validate the whole round before changing live nodes, preserving input focus.
    // （本物のノードを変える前にラウンド全体を検証する。失敗時に途中まで変わることがなく、入力中のフォーカスも保たれる）
    this.applyTo(projected, patches);
    if (inflightInputs) {
      const current = this.readInputs(body);
      const next = this.readInputs(projected);
      // HTML/text can change controls beyond the patch target or remove them.
      // Discard the entire stale round, including its derived outputs.
      //
      // 日本語
      // HTML/テキストの更新は、パッチ対象以外のコントロールを変えたり削除したりしうる。
      // （その場合も含めて）古くなったラウンドは、派生的な出力も含めて丸ごと破棄する。
      // 【補足】判定条件: 送信後に値が変わったコントロール（before と now が違う）について、
      //   ui.value で直接書き換えようとしている、または試し適用後の値（next）が今の値と違う → superseded。
      const superseded = Object.entries(current).some(([id, now]) => {
        const before = inflightInputs[id];
        return (
          (before?.value !== now.value || before?.checked !== now.checked) &&
          (patches.some((patch) => patch.kind === 'value' && patch.id === id) ||
            next[id]?.value !== now.value ||
            next[id]?.checked !== now.checked)
        );
      });
      if (superseded) return { kind: 'superseded', inputs: current };
    }
    this.applyTo(body, patches);
    this.fit();
    return { kind: 'applied', inputs: this.inputs() };
  }

  // 【補足】パッチを順に 1 件ずつ body に適用し、そのたびに validate() で全体を再検証する。
  // text は textContent（HTML として解釈しないので安全）、html はサニタイズしてから子要素を置換（要素数上限を事前計算）、
  // value は入力系要素の値だけを変更する。
  private applyTo(body: HTMLElement, patches: UiPatch[]): void {
    for (const patch of patches) {
      if (
        !patch ||
        typeof patch.id !== 'string' ||
        !ID.test(patch.id) ||
        typeof patch.value !== 'string'
      ) {
        throw new Error('Invalid view update.');
      }
      const element = body.querySelector<HTMLElement>(`[id="${patch.id}"]`);
      if (!element)
        throw new Error('A view update referenced a missing element.');
      switch (patch.kind) {
        case 'text':
          element.textContent = patch.value;
          break;
        case 'html': {
          const fragment = this.markup(patch.value);
          const nextCount =
            body.querySelectorAll('*').length -
            element.querySelectorAll('*').length +
            fragment.querySelectorAll('*').length;
          if (nextCount > MAX_NODES)
            throw new Error('The view contains too many elements.');
          element.replaceChildren(fragment);
          break;
        }
        case 'value':
          if (!['INPUT', 'SELECT', 'TEXTAREA'].includes(element.tagName))
            throw new Error('Only inputs have editable values.');
          (element as Control).value = patch.value;
          break;
        default:
          throw new Error('Unsupported view update.');
      }
      this.validate(body);
    }
  }

  /** Sizes the frame to its content within the view height bounds. （フレームの高さを、上下限の範囲内で内容に合わせる） */
  fit(): void {
    const body = this.content?.body;
    const view = this.content?.defaultView;
    // A hidden or zero-width frame lays its text out one character per line;
    // measuring then would flash a card thousands of pixels tall.
    // （非表示や幅 0 のフレームではテキストが 1 文字ずつ改行されるので、そのとき測ると
    //   一瞬だけ数千ピクセルの高さのカードが表示されてしまう。だから測らない）
    if (!body || !view || this.frame.hidden || this.frame.clientWidth === 0)
      return;
    // The root's scroll height never drops below the frame, so measure the
    // body and its margins to let the frame shrink as well as grow. Measure at
    // the minimum height so content sized by the viewport (100vh, height:100%)
    // cannot grow the frame on every fit.
    //
    // 日本語
    // ルート要素の scrollHeight はフレームの高さ未満にはならない（縮められない）ので、body とその余白を測って
    // 伸びるだけでなく縮むこともできるようにする。また、いったん最小の高さにしてから測ることで、
    // ビューポート基準で大きさが決まる内容（100vh や height:100%）が fit のたびにフレームを拡大し続けるのを防ぐ。
    this.fittedWidth = this.frame.clientWidth;
    this.frame.style.height = `${MIN_VIEW_HEIGHT}px`;
    const style = view.getComputedStyle(body);
    const content =
      body.getBoundingClientRect().height +
      (parseFloat(style.marginTop) || 0) +
      (parseFloat(style.marginBottom) || 0);
    const height = Math.min(
      MAX_VIEW_HEIGHT,
      Math.max(MIN_VIEW_HEIGHT, Math.ceil(content) + 2),
    );
    this.frame.style.height = `${height}px`;
  }

  // 【補足】停止処理。マウント待ちを中断し、イベントリスナーを外し、body を inert（操作不可）にする。
  // 表示内容自体は残るので、停止後もユーザーは最後の結果を見られる。
  stop(): void {
    this.stopped = true;
    this.cancelMount?.();
    this.cancelMount = undefined;
    this.cleanup?.();
    this.frame.onload = null;
    if (this.content) this.content.body.inert = true;
  }
}
