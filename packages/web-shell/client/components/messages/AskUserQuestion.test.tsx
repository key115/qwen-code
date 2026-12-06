// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import type { PermissionRequest } from '../../adapters/types';
import { AskUserQuestion, type AskUserQuestionDraft } from './AskUserQuestion';
import { BrowserTurnNotifications } from '../../browser-turn-notifications';

// 【補足】このファイルの役割: ./AskUserQuestion.tsx（エージェントが ask_user_question ツールでユーザーに質問したとき、
// 回答を選択・入力して送信するパネル UI）の振る舞いを jsdom で検証するテスト。
// 呼び出し元は ../MessageList.tsx / ../../chat-core/ChatSurface.tsx など。回答は onConfirm(requestId, optionId, answers, structured?)
// で上位（デーモンへの権限応答）に渡される。主な検証観点:
// - アクセシビリティ（dialog / radiogroup / toggle button のロール、フォーカス管理、キーボード操作）
// - 単一選択・複数選択・「その他（Other）」の自由入力、複数質問の前後移動とショートカット
// - 送信中のロック、失敗時のエラー報告と再試行、古いリクエストの結果を無視する競合対策
// - 管理（managed）質問の契約: required / allowText / multilineText / 下書き（draft）の復元と通知
// 【補足】IS_REACT_ACT_ENVIRONMENT=true は React に「テスト環境では act() で更新を包む」ことを伝える設定。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】テスト用の権限リクエスト（PermissionRequest）。options は「送信」（allow_once）と「キャンセル」（reject_once）の 2 択で、
// 実際の質問内容は rawInput.questions に入る（ツール呼び出しの引数そのもの）。これは単一選択・1 問のケース。
const request: PermissionRequest = {
  id: 'req-1',
  content: [],
  options: [
    { id: 'submit', label: 'Submit', kind: 'allow_once' },
    { id: 'cancel', label: 'Cancel', kind: 'reject_once' },
  ],
  rawInput: {
    questions: [
      {
        question: 'Pick a color',
        header: 'Color',
        options: [
          { label: 'Red', description: 'warm' },
          { label: 'Blue', description: 'cool' },
        ],
      },
    ],
  },
};

// 【補足】複数選択（multiSelect: true）の質問 1 問のリクエスト。
const multiRequest: PermissionRequest = {
  id: 'req-multi',
  content: [],
  options: [
    { id: 'submit', label: 'Submit', kind: 'allow_once' },
    { id: 'cancel', label: 'Cancel', kind: 'reject_once' },
  ],
  rawInput: {
    questions: [
      {
        question: 'Pick options',
        header: 'Options',
        options: [
          { label: 'Option A', description: 'a' },
          { label: 'Option B', description: 'b' },
          { label: 'Option C', description: 'c' },
        ],
        multiSelect: true,
      },
    ],
  },
};

// 【補足】質問が 2 問（色・サイズ）あるリクエスト。スプレッド構文（...）で request を複製し、質問を 1 つ追加している。
// `as NonNullable<...>['questions']` は rawInput が省略可能（undefined の可能性）な型を、非 null として扱うための型アサーション。
const multipleQuestionsRequest: PermissionRequest = {
  ...request,
  id: 'req-multiple',
  rawInput: {
    questions: [
      ...(request.rawInput?.questions as NonNullable<
        PermissionRequest['rawInput']
      >['questions']),
      {
        question: 'Pick a size',
        header: 'Size',
        options: [
          { label: 'Small', description: 'compact' },
          { label: 'Large', description: 'roomy' },
        ],
      },
    ],
  },
};

// 【補足】各テストで共有するマウント先と、モックのコールバック。onConfirm は既定で「受理された（true）」を返す。
let root: Root | null = null;
let container: HTMLDivElement | null = null;
let onConfirm: ReturnType<typeof vi.fn>;
let onError: ReturnType<typeof vi.fn>;

beforeEach(() => {
  onConfirm = vi.fn().mockResolvedValue(true);
  onError = vi.fn();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

// 【補足】既存のルートに対して props を変えて再描画するヘルパー（同じコンポーネントインスタンスを維持したまま更新できる）。
// keyboardActive: このパネルがキーボード操作の対象か（分割表示で他のパネルが上にある場合は false）。
// onAskDetails: 「詳細を尋ねる」ボタン用コールバック。disabled: 読み取り専用表示か。
function rerender(
  keyboardActive?: boolean,
  req: PermissionRequest = request,
  onAskDetails?: () => void,
  disabled?: boolean,
): void {
  act(() =>
    root!.render(
      <I18nProvider language="en">
        <AskUserQuestion
          request={req}
          onConfirm={onConfirm}
          onError={onError}
          keyboardActive={keyboardActive}
          onAskDetails={onAskDetails}
          disabled={disabled}
        />
      </I18nProvider>,
    ),
  );
}

// 【補足】コンテナを作ってマウントする初回描画ヘルパー。
function render(
  keyboardActive?: boolean,
  req: PermissionRequest = request,
  onAskDetails?: () => void,
  disabled?: boolean,
): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  rerender(keyboardActive, req, onAskDetails, disabled);
}

// 【補足】選択肢ボタン（末尾の「その他」トリガーを含む）を DOM 順に取得する。
function optionButtons(): HTMLButtonElement[] {
  return Array.from(
    container!.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-ask-option]',
    ),
  );
}

// 【補足】送信ボタンを、英語/中国語および「送信中...」の表示文字列から探す。
function submitButton(): HTMLButtonElement | null {
  return (
    Array.from(container!.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) =>
        b.textContent === 'Submit' ||
        b.textContent === 'Submitting...' ||
        b.textContent === '提交' ||
        b.textContent === '提交中...',
    ) ?? null
  );
}

// 【補足】指定要素で keydown を発火するヘルパー。戻り値のイベントで defaultPrevented（preventDefault されたか）を検証できる。
// Omit<..., 'key' | 'bubbles'> は「key と bubbles を除いた型」を作る TypeScript のユーティリティ型。
function pressKey(
  target: Element,
  key: string,
  init: Omit<KeyboardEventInit, 'key' | 'bubbles'> = {},
): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    ...init,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

// 【補足】外部から resolve / reject できる Promise を作るヘルパー（Java の CompletableFuture に近い）。
// onConfirm を「保留中」にしたまま UI の状態（送信中ロックなど）を検証するために使う。
// `let resolve!:` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// 【補足】単一質問を中心に、アクセシビリティ・キーボード操作・送信処理を検証するグループ。
describe('AskUserQuestion accessibility', () => {
  // 【補足】パネルが非モーダルの dialog で、選択肢が本物の <button> であり、最初の選択肢にフォーカスが当たること。
  it('exposes a non-modal dialog of real buttons and focuses the first option', () => {
    render(undefined);
    const panel = container!.querySelector('[data-web-shell-ask-panel]');
    expect(panel?.getAttribute('role')).toBe('dialog');
    expect(panel?.hasAttribute('aria-modal')).toBe(false);

    // Two answer options + the "Other" trigger.
    // 2 つの回答選択肢 + 「その他（Other）」のトリガー。
    const opts = optionButtons();
    expect(opts).toHaveLength(3);
    expect(opts.every((o) => o.tagName === 'BUTTON')).toBe(true);
    expect(document.activeElement).toBe(opts[0]);
  });

  // 【補足】単一選択の選択肢が radiogroup 内の radio として公開されること（スクリーンリーダー向けの意味付け）。
  it('exposes single-select options as radios in a radiogroup', () => {
    render(undefined);
    const panel = container!.querySelector('[data-web-shell-ask-panel]')!;
    expect(panel.querySelector('[role="radiogroup"]')).not.toBeNull();

    const opts = optionButtons();
    // Radios (not toggle buttons) convey mutual exclusivity; the default first
    // option is checked.
    // トグルボタンではなくラジオを使うことで「どれか 1 つだけ」であることが伝わる。既定では最初の選択肢がチェック済み。
    expect(opts[0]!.getAttribute('role')).toBe('radio');
    expect(opts[0]!.getAttribute('aria-checked')).toBe('true');
    expect(opts[1]!.getAttribute('aria-checked')).toBe('false');
    expect(opts[0]!.hasAttribute('aria-pressed')).toBe(false);
  });

  // 【補足】矢印キーはハイライト（フォーカス）だけでなく、選択中の回答そのものも変えること。
  it('arrow keys change the single-select answer, not just the highlight', () => {
    // Radiogroup contract: arrow keys move focus AND selection. aria-checked
    // must follow the option the user moved to, and Submit must send it — not
    // the originally-checked default.
    // radiogroup の約束事: 矢印キーはフォーカスと選択の両方を動かす。aria-checked はユーザーが移動した選択肢に追従し、
    // 送信されるのも最初にチェックされていた既定値ではなくその選択肢でなければならない。
    render(undefined);
    const opts = optionButtons();
    pressKey(opts[0]!, 'ArrowDown'); // Red -> Blue （赤から青へ）

    expect(opts[1]!.getAttribute('aria-checked')).toBe('true');
    expect(opts[0]!.getAttribute('aria-checked')).toBe('false');

    act(() => {
      submitButton()!.click();
    });
    expect(onConfirm).toHaveBeenCalledWith('req-1', 'submit', { '0': 'Blue' });
  });

  // 【補足】Home/End キーも同様に回答を変える（radiogroup の約束事）。
  it('Home/End change the single-select answer too (radiogroup contract)', () => {
    render(undefined);
    const opts = optionButtons();
    pressKey(opts[0]!, 'ArrowDown'); // -> Blue, answer=Blue （→青。回答も青になる）
    expect(opts[1]!.getAttribute('aria-checked')).toBe('true');

    // Home jumps to the first option and commits it as the answer.
    // Home は最初の選択肢へジャンプし、それを回答として確定する。
    pressKey(opts[1]!, 'Home');
    expect(document.activeElement).toBe(opts[0]);
    expect(opts[0]!.getAttribute('aria-checked')).toBe('true');
    expect(opts[1]!.getAttribute('aria-checked')).toBe('false');

    act(() => {
      submitButton()!.click();
    });
    expect(onConfirm).toHaveBeenCalledWith('req-1', 'submit', { '0': 'Red' });
  });

  // 【補足】フォーカスを「その他」へ移すと、通常の選択肢の回答は解除されること。
  it('moving to "Other" clears the regular single-select answer', () => {
    render(undefined);
    const opts = optionButtons(); // [Red, Blue, "Other" trigger] （[赤, 青, 「その他」トリガー]）
    pressKey(opts[0]!, 'ArrowDown'); // -> Blue, checked （→青。チェック済み）
    expect(opts[1]!.getAttribute('aria-checked')).toBe('true');

    // Arrow onto "Other": no regular option may stay checked while focus is on
    // "Other" (the custom answer isn't committed until the user types it).
    // 矢印キーで「その他」に移動したら、フォーカスが「その他」にある間は通常の選択肢をチェック状態のままにしてはいけない
    // （自由入力の回答は、ユーザーが入力するまで確定しないため）。
    pressKey(opts[1]!, 'ArrowDown'); // -> Other （→その他）
    expect(document.activeElement).toBe(opts[2]);
    expect(opts[0]!.getAttribute('aria-checked')).toBe('false');
    expect(opts[1]!.getAttribute('aria-checked')).toBe('false');
  });

  // 【補足】「その他」行の余白（トリガーボタン以外の部分）をクリックしても入力欄が開くこと。
  it('clicking the "Other" row padding (not just the trigger) opens the input', () => {
    render(undefined);
    const trigger = optionButtons()[2]; // custom trigger button （自由入力用トリガーボタン）
    const row = trigger.parentElement!; // the .option wrapper (cursor:pointer) （.option のラッパー要素。cursor:pointer）
    // A mouse user clicking the row's padding area must also activate "Other".
    // マウスで行の余白部分をクリックした場合も「その他」を有効化しなければならない。
    act(() => {
      row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container!.querySelector('input')).not.toBeNull();
  });

  // 【補足】入力欄が開いた状態で行の余白を mousedown しても、入力欄からフォーカスが外れないこと。
  // 行の mousedown は preventDefault（既定動作＝フォーカス移動の抑止）し、入力欄自体の mousedown は妨げない。
  it('keeps the custom input focused when its row padding is clicked', () => {
    render(undefined);
    act(() => optionButtons()[2]!.click());
    const input = container!.querySelector<HTMLInputElement>('input')!;
    const row = input.parentElement!;
    expect(document.activeElement).toBe(input);

    const inputMouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    act(() => input.dispatchEvent(inputMouseDown));
    expect(inputMouseDown.defaultPrevented).toBe(false);

    const rowMouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      row.dispatchEvent(rowMouseDown);
    });

    expect(rowMouseDown.defaultPrevented).toBe(true);
    expect(container!.querySelector('input')).toBe(input);
    expect(document.activeElement).toBe(input);
  });

  // 【補足】展開時のダイアログ名（aria-labelledby）が、ツール名と質問文の 2 要素を参照していること。
  it('names the expanded dialog with both the tool name and the question', () => {
    render(undefined);
    const panel = container!.querySelector('[data-web-shell-ask-panel]')!;
    const labelledby = panel.getAttribute('aria-labelledby');
    expect(labelledby).toBeTruthy();
    // aria-labelledby must reference two existing elements (tool name + question)
    // so the tool-name context isn't dropped when the dialog is expanded.
    // aria-labelledby は既存の 2 要素（ツール名 + 質問）を参照しなければならない。
    // そうしないと、ダイアログを展開したときにツール名という文脈が失われる。
    const referenced = labelledby!
      .split(' ')
      .map((id) => document.getElementById(id));
    expect(referenced).toHaveLength(2);
    expect(referenced.every((el) => el !== null)).toBe(true);
    expect(
      referenced.some((el) => el!.textContent!.includes('Pick a color')),
    ).toBe(true);
  });

  // 【補足】keyboardActive=false（分割表示の背面ペインなど）のときはフォーカスを奪わないこと。
  it('does not steal focus when keyboardActive is false (split-view panes)', () => {
    render(false);
    expect(optionButtons().some((o) => o === document.activeElement)).toBe(
      false,
    );
  });

  // 【補足】矢印キーでフォーカスが移動し、ロービングタブインデックス（roving tabindex: フォーカス中だけ tabIndex=0、他は -1）になること。
  it('moves focus between options with arrow keys', () => {
    render(undefined);
    const opts = optionButtons();
    expect(document.activeElement).toBe(opts[0]);

    pressKey(opts[0]!, 'ArrowDown');
    expect(document.activeElement).toBe(opts[1]);
    expect(opts[1]!.tabIndex).toBe(0);
    expect(opts[0]!.tabIndex).toBe(-1);
  });

  // 【補足】クリックで選択して送信すると、{ 質問の添字: 回答ラベル } の形で onConfirm に渡ること。
  it('selects an option then submits the answer', () => {
    render(undefined);
    act(() => {
      optionButtons()[1]!.click();
    });
    act(() => {
      submitButton()!.click();
    });
    expect(onConfirm).toHaveBeenCalledWith('req-1', 'submit', { '0': 'Blue' });
  });

  // 【補足】数字キー（'2' で 2 番目）による選択ショートカットが、パネル内で効くこと。
  it('picks by digit shortcut, scoped to the panel', () => {
    render(undefined);
    pressKey(optionButtons()[0]!, '2');
    act(() => {
      submitButton()!.click();
    });
    expect(onConfirm).toHaveBeenCalledWith('req-1', 'submit', { '0': 'Blue' });
  });

  // 【補足】Escape で質問を無視（キャンセル）し、reject 系オプション 'cancel' で応答すること。
  it('ignores (cancels) on Escape', () => {
    render(undefined);
    pressKey(optionButtons()[0]!, 'Escape');
    expect(onConfirm).toHaveBeenCalledWith('req-1', 'cancel', undefined);
  });

  // 【補足】Home/End で先頭/末尾（「その他」トリガー）へ移動すること。
  it('jumps to first/last with Home/End', () => {
    render(undefined);
    const opts = optionButtons(); // [Red, Blue, "Other" trigger] （[赤, 青, 「その他」トリガー]）
    expect(document.activeElement).toBe(opts[0]);

    pressKey(opts[0]!, 'End');
    expect(document.activeElement).toBe(opts[2]);
    expect(opts[2]!.tabIndex).toBe(0);

    pressKey(opts[2]!, 'Home');
    expect(document.activeElement).toBe(opts[0]);
    expect(opts[0]!.tabIndex).toBe(0);
  });

  // 【補足】キーボード操作が再び有効になったとき、安全側の既定値ではなく、ユーザーが選んでいた選択肢にフォーカスを戻すこと。
  it('restores the selected option when re-activated, not the safe default', () => {
    // Mirrors the ToolApproval guard: a covering panel flips keyboardActive
    // false then true; focus must return to the option the user had selected,
    // not snap back to the default (which would silently change what Enter
    // submits).
    // ToolApproval のガードと同じ考え方: 上に重なるパネルが開くと keyboardActive が false→true と切り替わる。
    // そのときフォーカスはユーザーが選んでいた選択肢に戻るべきで、既定値に戻ってはならない
    // （戻ると Enter で送信される内容が黙って変わってしまう）。
    render(undefined); // keyboardActive=true (topmost) （keyboardActive=true、つまり最前面）
    const opts = optionButtons(); // [Red, Blue, "Other" trigger] （[赤, 青, 「その他」トリガー]）
    pressKey(opts[0]!, 'ArrowDown');
    expect(document.activeElement).toBe(opts[1]);

    rerender(false); // a covering panel opens （上に重なるパネルが開く）
    rerender(true); // it closes （それが閉じる）

    expect(document.activeElement).toBe(opts[1]);
  });

  // 【補足】「その他」にフォーカスがあった状態で再有効化されたら、そのトリガーにフォーカスを戻すこと。
  it('restores focus to the "Other" trigger when re-activated', () => {
    // Covers the focus effect's customRef branch (idx === options.length): when
    // the "Other" option is current and a covering panel closes, focus must
    // return to its trigger rather than falling back to body/an option.
    // フォーカス用 effect の customRef 分岐（idx === options.length）を網羅する: 「その他」が現在位置のときに上のパネルが閉じたら、
    // フォーカスは body や他の選択肢ではなく、そのトリガーに戻らなければならない。
    render(undefined);
    const opts = optionButtons(); // [Red, Blue, "Other" trigger] （[赤, 青, 「その他」トリガー]）
    pressKey(opts[0]!, 'End'); // End → last item = the "Other" trigger （End → 最後の項目＝「その他」トリガー）
    expect(document.activeElement).toBe(opts[2]);

    rerender(false);
    rerender(true);

    expect(document.activeElement).toBe(opts[2]);
  });

  // 【補足】有効な状態で新しい質問（別 id のリクエスト）が届いたら、最初の選択肢にフォーカスすること。
  it('focuses the first option when a new question arrives while active', () => {
    // Symmetric to the ToolApproval guard. The focus effect reads
    // selectedIdxRef.current (written by a separate reset effect), so an
    // effect-ordering refactor could silently break focus on new-question
    // arrival — lock the behavior in.
    // ToolApproval のガードと対になるテスト。フォーカス用 effect は selectedIdxRef.current（別のリセット用 effect が書き込む）を読むので、
    // effect の実行順を変えるリファクタリングで、新しい質問到着時のフォーカスが黙って壊れる可能性がある。その振る舞いをここで固定する。
    render(undefined);
    const opts = optionButtons();
    pressKey(opts[0]!, 'ArrowDown');
    expect(document.activeElement).toBe(opts[1]);

    rerender(true, { ...request, id: 'req-2' });
    expect(document.activeElement).toBe(optionButtons()[0]);
  });

  // 【補足】2 問目を表示中に、質問数の少ない新しいリクエストが来ても例外にならず、1 問目から表示し直すこと（添字の範囲外アクセス防止）。
  it('handles a shorter new request while viewing a later question', () => {
    render(undefined, multipleQuestionsRequest);
    pressKey(optionButtons()[0]!, 'Enter');

    expect(() =>
      rerender(undefined, { ...request, id: 'req-shorter' }),
    ).not.toThrow();
    expect(container!.textContent).toContain('Pick a color');
    expect(document.activeElement).toBe(optionButtons()[0]);
  });

  // 【補足】同じ質問数の新しいリクエストが来た場合も、1 問目に戻って新しい内容を表示しフォーカスすること。
  it('focuses the first question when a same-length new request arrives', () => {
    render(undefined, multipleQuestionsRequest);
    pressKey(optionButtons()[0]!, 'Enter');
    expect(container!.textContent).toContain('Pick a size');

    const replacementRequest: PermissionRequest = {
      ...multipleQuestionsRequest,
      id: 'req-replacement',
      rawInput: {
        questions: [
          {
            question: 'Pick a shape',
            header: 'Shape',
            options: [{ label: 'Circle', description: 'round' }],
          },
          {
            question: 'Pick a speed',
            header: 'Speed',
            options: [{ label: 'Fast', description: 'quick' }],
          },
        ],
      },
    };
    rerender(undefined, replacementRequest);

    expect(container!.textContent).toContain('Pick a shape');
    expect(optionButtons()[0]!.textContent).toContain('Circle');
    expect(document.activeElement).toBe(optionButtons()[0]);
  });

  // 【補足】再描画を挟まずに ArrowDown が連続しても、カーソルが 2 つ進むこと（キー押しっぱなしのオートリピート対策）。
  it('advances on rapid repeated ArrowDown without a re-render in between', () => {
    // Regression: moveSelection must write selectedIdxRef synchronously, else a
    // held key (repeating faster than React re-renders) reads a stale ref and
    // the cursor sticks. Two keydowns in one act() run before any re-render.
    // 回帰テスト: moveSelection は selectedIdxRef を同期的に書き換えなければならない。そうしないと、
    // 押しっぱなしのキー（React の再描画より速く繰り返される）が古い ref を読み、カーソルが止まってしまう。
    // 1 回の act() 内の 2 回の keydown は、どちらも再描画の前に実行される。
    render(undefined);
    const opts = optionButtons();
    expect(document.activeElement).toBe(opts[0]);

    act(() => {
      opts[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
      opts[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(opts[2]);
  });

  // 【補足】「その他」の入力欄で数字を打っても、選択ショートカットとして扱わないこと。
  it('does not treat digits as shortcuts while typing in the custom input', () => {
    render(undefined);
    // Reveal the "Other" input.
    // 「その他」の入力欄を表示する。
    act(() => {
      optionButtons()[2]!.click();
    });
    const input = container!.querySelector('input');
    expect(input).not.toBeNull();

    const event = new KeyboardEvent('keydown', {
      key: '1',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      input!.dispatchEvent(event);
    });
    // isEditableTarget exempts the input: the digit is typed, not a shortcut
    // (an unguarded handler would have called preventDefault).
    // isEditableTarget が入力欄を除外している: 数字はショートカットではなく文字として入力される
    // （ガードの無いハンドラなら preventDefault を呼んでいたはず）。
    expect(event.defaultPrevented).toBe(false);
  });

  // 【補足】入力欄で Escape を押すと編集を終了するだけ（入力済みの値は「その他」行に残る）で、もう一度 Escape で質問をキャンセルすること。
  // 【補足】React 管理下の input に値を入れるには、HTMLInputElement.prototype の value セッターを直接呼んでから
  // input イベントを発火する必要がある（input.value = ... だと React が変更を検知しないため）。このファイルで繰り返し使う定型手順。
  it('exits custom-input editing on Escape, then cancels on a second Escape', () => {
    render(undefined);
    act(() => {
      optionButtons()[2]!.click();
    });
    const input = container!.querySelector<HTMLInputElement>('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Purple');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    pressKey(input, 'Escape');

    expect(onConfirm).not.toHaveBeenCalled();
    expect(container!.querySelector('input')).toBeNull();
    const other = optionButtons()[2]!;
    expect(other.textContent).toContain('Purple');
    expect(document.activeElement).toBe(other);

    pressKey(other, 'Escape');
    expect(onConfirm).toHaveBeenCalledWith('req-1', 'cancel', undefined);
  });

  // 【補足】IME（日本語入力などの変換）中の Escape は IME に任せ、入力欄を閉じないこと。
  // 変換中の判定は isComposing=true と、古いブラウザ向けの keyCode=229 の両方を確認している。
  it('leaves custom-input Escape to an active IME composition', () => {
    render(undefined);
    act(() => {
      optionButtons()[2]!.click();
    });
    const input = container!.querySelector<HTMLInputElement>('input')!;
    const event = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, 'isComposing', { value: true });

    act(() => input.dispatchEvent(event));

    expect(event.defaultPrevented).toBe(false);
    expect(container!.querySelector('input')).toBe(input);
    expect(onConfirm).not.toHaveBeenCalled();

    const keyCodeEvent = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(keyCodeEvent, 'keyCode', { value: 229 });
    act(() => input.dispatchEvent(keyCodeEvent));
    expect(keyCodeEvent.defaultPrevented).toBe(false);
    expect(container!.querySelector('input')).toBe(input);
  });

  // 【補足】IME 変換中の Enter（変換の確定）で回答を送信しないこと。isComposing と keyCode=229 の両方を確認。
  it('leaves custom-input Enter to an active IME composition', () => {
    render(undefined);
    act(() => {
      optionButtons()[2]!.click();
    });
    const input = container!.querySelector<HTMLInputElement>('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Purple');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const composingEvent = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(composingEvent, 'isComposing', { value: true });
    act(() => input.dispatchEvent(composingEvent));

    expect(composingEvent.defaultPrevented).toBe(false);
    expect(container!.querySelector('input')).toBe(input);
    expect(onConfirm).not.toHaveBeenCalled();

    const keyCodeEvent = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(keyCodeEvent, 'keyCode', { value: 229 });
    act(() => input.dispatchEvent(keyCodeEvent));

    expect(keyCodeEvent.defaultPrevented).toBe(false);
    expect(container!.querySelector('input')).toBe(input);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  // 【補足】フォーカスが送信ボタンなどのアクションボタンにあるときは、数字ショートカットで選択を変えないこと。
  it('does not apply option shortcuts when focus is on an action button', () => {
    render(undefined);
    act(() => {
      optionButtons()[1]!.click();
    });
    const submit = submitButton()!;
    submit.focus();

    pressKey(submit, '1', { cancelable: true });
    act(() => submit.click());
    expect(onConfirm).toHaveBeenCalledWith('req-1', 'submit', { '0': 'Blue' });
  });

  // 【補足】アクションボタンにフォーカスがあっても Escape でキャンセルできること。
  it('cancels on Escape from an action button', () => {
    render(undefined);
    const submit = submitButton()!;
    submit.focus();

    pressKey(submit, 'Escape', { cancelable: true });

    expect(onConfirm).toHaveBeenCalledWith('req-1', 'cancel', undefined);
  });

  // 【補足】質問が 1 問だけなら、選択肢上の Enter で直接送信すること。
  it('submits a single question directly with Enter', () => {
    render();
    act(() => optionButtons()[1]!.click());

    pressKey(optionButtons()[1]!, 'Enter');

    expect(onConfirm).toHaveBeenCalledWith('req-1', 'submit', {
      '0': 'Blue',
    });
  });

  // 【補足】送信ボタンなどパネル内の別の要素から矢印キーを押すと、選択肢のナビゲーションに戻ること。
  it('restores option navigation with arrows from another dialog control', () => {
    render(undefined);
    const submit = submitButton()!;
    submit.focus();

    pressKey(submit, 'ArrowDown');

    expect(document.activeElement).toBe(optionButtons()[0]);
    expect(optionButtons()[0]!.getAttribute('aria-checked')).toBe('true');

    pressKey(optionButtons()[0]!, 'ArrowDown');
    expect(document.activeElement).toBe(optionButtons()[1]);
  });

  // 【補足】質問文などパネル内の内容をクリックしたら、フォーカスをパネル自体に置き、以後のキーボード操作をパネル内に留めること。
  it('keeps keyboard navigation scoped after clicking dialog content', () => {
    render(undefined);
    const panel = container!.querySelector<HTMLElement>(
      '[data-web-shell-ask-panel]',
    )!;
    const questionText = Array.from(panel.querySelectorAll('p')).find(
      (element) => element.textContent === 'Pick a color',
    )!;

    act(() => {
      questionText.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(panel);

    pressKey(panel, 'ArrowDown');
    expect(document.activeElement).toBe(optionButtons()[0]);

    pressKey(optionButtons()[0]!, 'ArrowDown');
    expect(document.activeElement).toBe(optionButtons()[1]);
  });

  // 【補足】1 問だけの質問で、「その他」の自由入力を Enter で送信できること。
  it('submits a custom answer for a single question with Enter', () => {
    render();
    act(() => optionButtons()[2]!.click());
    const input = container!.querySelector<HTMLInputElement>('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Purple');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    pressKey(input, 'Enter');

    expect(onConfirm).toHaveBeenCalledWith('req-1', 'submit', {
      '0': 'Purple',
    });
  });

  // 【補足】Enter での送信が失敗（onConfirm が reject）したら、onError で報告し、入力値を保持した「その他」行にフォーカスを戻すこと。
  it('restores focus to the custom answer after Enter submission fails', async () => {
    onConfirm.mockRejectedValueOnce(new Error('network unavailable'));
    render();
    act(() => optionButtons()[2]!.click());
    const input = container!.querySelector<HTMLInputElement>('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Purple');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    pressKey(input, 'Enter');
    await act(async () => {
      await Promise.resolve();
    });

    const other = optionButtons()[2]!;
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'network unavailable' }),
      'Failed to submit answer',
    );
    expect(other.textContent).toContain('Purple');
    expect(document.activeElement).toBe(other);
  });

  // 【補足】送信の失敗を待つ間にユーザーがフォーカスを別の場所へ移した場合は、失敗後にフォーカスを奪い返さないこと。
  it('does not restore custom answer focus after focus moves elsewhere', async () => {
    const pending = deferred<boolean>();
    onConfirm.mockReturnValueOnce(pending.promise);
    const outsideButton = document.createElement('button');
    document.body.appendChild(outsideButton);
    render();
    act(() => optionButtons()[2]!.click());
    const input = container!.querySelector<HTMLInputElement>('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Purple');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    pressKey(input, 'Enter');
    outsideButton.focus();
    await act(async () => {
      pending.reject(new Error('network unavailable'));
      await Promise.resolve();
    });

    expect(document.activeElement).toBe(outsideButton);
    outsideButton.remove();
  });

  // 【補足】空白だけの自由入力は送信せず、Enter で入力欄を開き直すこと。
  it('reopens a whitespace-only custom answer instead of submitting it', () => {
    render();
    act(() => optionButtons()[2]!.click());
    const input = container!.querySelector<HTMLInputElement>('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, '   ');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    pressKey(input, 'Escape', { cancelable: true });
    const other = optionButtons()[2]!;
    pressKey(other, 'Enter', { cancelable: true });

    expect(onConfirm).not.toHaveBeenCalled();
    expect(container!.querySelector('input')).not.toBeNull();
    expect(document.activeElement).toBe(
      container!.querySelector<HTMLInputElement>('input'),
    );
  });

  // 【補足】送信が受理されたら（応答待ちの間も、受理後も）ボタンをロックし、二重送信しないこと。
  it('keeps an accepted submission locked while awaiting resolution', async () => {
    const pending = deferred<boolean>();
    onConfirm.mockReturnValue(pending.promise);
    render(undefined);

    act(() => {
      submitButton()!.click();
      submitButton()!.click();
    });

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(submitButton()!.disabled).toBe(true);
    expect(submitButton()!.textContent).toBe('Submitting...');

    await act(async () => {
      pending.resolve(true);
      await pending.promise;
    });

    expect(submitButton()!.disabled).toBe(true);
  });

  // 【補足】onConfirm が reject したらエラーを報告し、ボタンを再び押せるようにして再試行できること。
  it('reports a rejected submit and allows retrying', async () => {
    onConfirm
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockResolvedValueOnce(true);
    render(undefined);

    await act(async () => {
      submitButton()!.click();
      await Promise.resolve();
    });

    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'network unavailable' }),
      'Failed to submit answer',
    );
    expect(submitButton()!.disabled).toBe(false);

    act(() => {
      submitButton()!.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  // 【補足】onConfirm が false（受理されなかった）を返した場合も、エラーとして報告し再試行できること。
  it('reports an unaccepted submit and allows retrying', async () => {
    onConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    render(undefined);

    await act(async () => {
      submitButton()!.click();
      await Promise.resolve();
    });

    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Failed to submit answer' }),
      'Failed to submit answer',
    );
    expect(submitButton()!.disabled).toBe(false);

    act(() => {
      submitButton()!.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  // 【補足】古いリクエストの送信失敗が、新しいリクエストの送信中に届いても無視すること（競合状態 race condition 対策）。
  // 1 件目の送信中に別 id のリクエストへ切り替え、2 件目を送信してから 1 件目を reject させる。
  it('ignores a stale failure after a new request starts submitting', async () => {
    const first = deferred<boolean>();
    const second = deferred<boolean>();
    onConfirm
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    render(undefined);

    act(() => {
      submitButton()!.click();
    });
    rerender(undefined, { ...request, id: 'req-2' });
    act(() => {
      submitButton()!.click();
    });

    await act(async () => {
      first.reject(new Error('stale failure'));
      try {
        await first.promise;
      } catch {
        // Expected: the stale attempt rejects. （想定どおり: 古い試行は reject される）
      }
    });

    expect(onError).not.toHaveBeenCalled();
    expect(submitButton()!.disabled).toBe(true);
  });

  // 【補足】リクエストに送信用（allow_once）オプションが無い場合は onConfirm を呼ばず、エラーを報告すること。
  it('reports a missing submit option without calling onConfirm', () => {
    render(undefined, {
      ...request,
      options: request.options.filter((option) => option.kind !== 'allow_once'),
    });

    act(() => {
      submitButton()!.click();
    });

    expect(onConfirm).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Submit option is unavailable' }),
      'Submit option is unavailable',
    );
  });
});

// 【補足】複数の質問を順に回答するフロー（前後移動、ショートカット、自由入力）を検証するグループ。
describe('AskUserQuestion multiple questions', () => {
  // 【補足】Enter で次の質問へ進み、移動先の回答（選択肢）にフォーカスすること。
  it('advances with Enter and focuses the destination answer', () => {
    render(undefined, multipleQuestionsRequest);
    const firstQuestionOptions = optionButtons();
    pressKey(firstQuestionOptions[0]!, 'ArrowDown');

    pressKey(firstQuestionOptions[1]!, 'Enter');

    expect(container!.textContent).toContain('Pick a size');
    expect(document.activeElement).toBe(optionButtons()[0]);
  });

  // 【補足】前の質問に戻ったとき、チェック済みの回答にフォーカスが戻ること。
  it('restores focus to the checked answer when returning to a question', () => {
    render(undefined, multipleQuestionsRequest);
    pressKey(optionButtons()[0]!, 'ArrowDown');
    const next = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'next')!;
    act(() => next.click());
    const previous = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'previous')!;

    act(() => previous.click());

    const restoredOptions = optionButtons();
    expect(restoredOptions[1]!.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(restoredOptions[1]);
  });

  // 【補足】選択肢上で ←/→ キーを押すと前/次の質問へ移動すること。端ではヒントから「← previous」「→ next」が消える。
  it('moves between questions with horizontal arrows from an option', () => {
    render(undefined, multipleQuestionsRequest);
    pressKey(optionButtons()[0]!, 'Enter');

    expect(container!.textContent).toContain('← previous · ↑↓ select');
    pressKey(optionButtons()[0]!, 'ArrowLeft');

    expect(container!.textContent).toContain('Pick a color');
    expect(container!.textContent).not.toContain('← previous');

    pressKey(optionButtons()[0]!, 'ArrowRight');
    expect(container!.textContent).toContain('Pick a size');
    expect(container!.textContent).not.toContain('→ next');
  });

  // 【補足】アクションボタン上でも ←/→ キーで質問を移動できること。
  it('moves between questions with horizontal arrows from an action button', () => {
    render(undefined, multipleQuestionsRequest);
    const next = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'next')!;
    act(() => next.click());
    const submit = submitButton()!;
    submit.focus();

    pressKey(submit, 'ArrowLeft', { cancelable: true });
    expect(container!.textContent).toContain('Pick a color');

    submit.focus();
    pressKey(submit, 'ArrowRight', { cancelable: true });
    expect(container!.textContent).toContain('Pick a size');
  });

  // 【補足】空の「その他」に居たまま次へ進んで戻っても、既定の回答（先頭選択肢）を勝手に復元しないこと。
  // 未回答のままなので Ctrl+Enter でも送信されない。
  it('does not restore the default answer when returning to empty Other', () => {
    render(undefined, multipleQuestionsRequest);
    pressKey(optionButtons()[0]!, 'End');
    const next = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'next')!;
    act(() => next.click());
    const previous = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'previous')!;
    act(() => previous.click());

    const restoredOptions = optionButtons();
    expect(document.activeElement).toBe(restoredOptions[2]);
    expect(restoredOptions[0]!.getAttribute('aria-checked')).toBe('false');
    expect(restoredOptions[1]!.getAttribute('aria-checked')).toBe('false');

    pressKey(restoredOptions[2]!, 'Enter', {
      ctrlKey: true,
      cancelable: true,
    });
    expect(onConfirm).not.toHaveBeenCalled();
  });

  // 【補足】最後の質問で Enter を押すと、全回答をまとめて直接送信すること。
  it('submits directly when Enter is pressed on the last question', () => {
    render(undefined, multipleQuestionsRequest);
    pressKey(optionButtons()[0]!, 'Enter');
    pressKey(optionButtons()[0]!, 'Enter');

    expect(onConfirm).toHaveBeenCalledWith('req-multiple', 'submit', {
      '0': 'Red',
      '1': 'Small',
    });
  });

  // 【補足】全質問に回答済みなら、Command/Ctrl+Enter でどこからでも全回答を送信できること。
  it('submits all answers with Command/Ctrl+Enter when complete', () => {
    render(undefined, multipleQuestionsRequest);
    pressKey(optionButtons()[0]!, 'Enter');

    pressKey(optionButtons()[1]!, 'Enter', { ctrlKey: true });

    expect(onConfirm).toHaveBeenCalledWith('req-multiple', 'submit', {
      '0': 'Red',
      '1': 'Small',
    });
  });

  // 【補足】未回答の質問が残っている場合、Command/Ctrl+Enter は既定動作を止めるだけで送信しないこと。
  it('does not submit incomplete answers with Command/Ctrl+Enter', () => {
    render(undefined, multipleQuestionsRequest);

    const event = pressKey(optionButtons()[0]!, 'Enter', {
      metaKey: true,
      cancelable: true,
    });

    expect(event.defaultPrevented).toBe(true);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  // 【補足】自由入力欄から修飾キー+Enter を押しても、未回答が残っていれば送信しないこと（Control / Command の両方）。
  it.each([
    ['Control', { ctrlKey: true }],
    ['Command', { metaKey: true }],
  ] as const)(
    'does not submit incomplete answers from custom input with %s+Enter',
    (_modifier, modifierInit) => {
      render(undefined, multipleQuestionsRequest);
      act(() => optionButtons()[2]!.click());
      const input = container!.querySelector<HTMLInputElement>('input')!;
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )?.set?.call(input, 'Purple');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });

      const event = pressKey(input, 'Enter', {
        ...modifierInit,
        cancelable: true,
      });

      expect(event.defaultPrevented).toBe(true);
      expect(onConfirm).not.toHaveBeenCalled();
    },
  );

  // 【補足】グローバルなショートカットを aria-keyshortcuts と data-shortcut（表示用）でアクションボタンに関連付けていること。
  // Mac では ⌘↵、それ以外では Ctrl↵ と表示されるため、正規表現でどちらも許容している。
  it('associates global shortcuts with their action buttons', () => {
    render();

    const ignore = Array.from(container!.querySelectorAll('button')).find(
      (button) => button.textContent === 'Ignore',
    )!;
    expect(ignore.getAttribute('aria-keyshortcuts')).toBe('Escape');
    expect(ignore.dataset.shortcut).toBe('Esc');

    const submit = submitButton()!;
    expect(submit.getAttribute('aria-keyshortcuts')).toBe(
      'Control+Enter Meta+Enter',
    );
    expect(submit.dataset.shortcut).toMatch(/^(Ctrl↵|⌘↵)$/);
  });

  // 【補足】状況に応じたキーボード操作ヒントの文言を検証する（1 問/複数問、入力欄の開閉、入力の有無で変わる）。
  // 途中で一度 unmount して、複数質問のリクエストで描画し直している。
  it('shows contextual keyboard hints', () => {
    render();
    expect(container!.textContent).toContain('↑↓ select · Enter submit');
    expect(container!.textContent).not.toContain('Esc ignore');
    expect(container!.textContent).not.toContain('⌘/Ctrl+Enter');
    const singleHint = Array.from(container!.querySelectorAll('p')).find(
      (element) => element.textContent?.includes('Enter submit'),
    );
    expect(singleHint?.parentElement).toBe(submitButton()?.parentElement);
    act(() => optionButtons()[2]!.click());
    expect(container!.textContent).toContain(
      'Type an answer · Esc stop editing',
    );
    const input = container!.querySelector<HTMLInputElement>('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Purple');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container!.textContent).toContain('Enter submit · Esc stop editing');
    expect(container!.textContent).not.toContain('⌘/Ctrl+Enter');

    act(() => root?.unmount());
    container?.remove();
    root = null;
    container = null;

    render(undefined, multipleQuestionsRequest);
    expect(container!.textContent).toContain('↑↓ select · Enter next');
    expect(container!.textContent).not.toContain('Esc ignore');
    expect(container!.textContent).not.toContain('⌘/Ctrl+Enter');

    act(() => optionButtons()[2]!.click());
    expect(container!.textContent).toContain(
      'Type an answer · Esc stop editing',
    );
    expect(container!.textContent).not.toContain('⌘/Ctrl+Enter');
  });

  // 【補足】空の「その他」行にフォーカスがあるときは、Enter を「編集」と案内し、Enter で入力欄が開くこと。
  it('describes Enter as editing when the empty custom row is focused', () => {
    render();
    pressKey(optionButtons()[0]!, 'End');

    expect(container!.textContent).toContain('↑↓ select · Enter edit');
    expect(container!.textContent).not.toContain('Esc ignore');
    expect(container!.textContent).not.toContain('Enter submit');

    pressKey(optionButtons()[2]!, 'Enter');
    expect(container!.querySelector('input')).not.toBeNull();
  });

  // 【補足】ダイアログを折りたたんでいる間は、ショートカットのフッターを隠すこと。開閉ボタンの aria-expanded も確認する。
  it('keeps the shortcut footer hidden while the dialog is collapsed', () => {
    render();
    const panel = container!.querySelector('[data-web-shell-ask-panel]')!;
    const collapse = container!.querySelector<HTMLButtonElement>(
      '[aria-label="Collapse"]',
    )!;

    expect(collapse.textContent).toBe('Collapse');
    expect(collapse.getAttribute('aria-expanded')).toBe('true');
    act(() => collapse.click());

    expect(panel.getAttribute('aria-labelledby')).toBeNull();
    expect(container!.textContent).not.toContain('Enter submit');
    const expand = container!.querySelector<HTMLButtonElement>(
      '[aria-label="Expand"]',
    )!;
    expect(expand.textContent).toBe('Expand');
    expect(expand.getAttribute('aria-expanded')).toBe('false');
    act(() => expand.click());
    expect(container!.textContent).toContain('Enter submit');
  });

  // 【補足】折りたたみ中は Escape や Ctrl+Enter のアクションショートカットを無効（既定動作だけ止めて何もしない）にすること。
  it('keeps action shortcuts inert while the dialog is collapsed', () => {
    render(undefined, multipleQuestionsRequest);
    const collapse = container!.querySelector<HTMLButtonElement>(
      '[aria-label="Collapse"]',
    )!;
    act(() => collapse.click());
    const expand = container!.querySelector<HTMLButtonElement>(
      '[aria-label="Expand"]',
    )!;

    const escapeEvent = pressKey(expand, 'Escape', { cancelable: true });
    const submitEvent = pressKey(expand, 'Enter', {
      ctrlKey: true,
      cancelable: true,
    });

    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(submitEvent.defaultPrevented).toBe(true);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(container!.querySelector('[aria-label="Expand"]')).not.toBeNull();
  });

  // 【補足】最後の質問では Enter 自体が送信になるので、⌘/Ctrl+Enter のグローバルショートカットを案内しないこと。
  it('does not advertise the global submit shortcut on the last question', () => {
    render(undefined, multipleQuestionsRequest);
    pressKey(optionButtons()[0]!, 'Enter');

    expect(container!.textContent).toContain('↑↓ select · Enter submit');
    expect(container!.textContent).not.toContain('Esc ignore');
    expect(container!.textContent).not.toContain('⌘/Ctrl+Enter');

    act(() => optionButtons()[2]!.click());
    expect(container!.textContent).toContain(
      'Type an answer · Esc stop editing',
    );
    expect(container!.textContent).not.toContain('⌘/Ctrl+Enter');
  });

  // 【補足】自由入力の回答を Enter で確定し、次の質問へ進むこと。
  it('confirms a custom answer with Enter and advances', () => {
    render(undefined, multipleQuestionsRequest);
    act(() => optionButtons()[2]!.click());
    const input = container!.querySelector<HTMLInputElement>('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Purple');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    pressKey(input, 'Enter');

    expect(container!.textContent).toContain('Pick a size');
    expect(document.activeElement).toBe(optionButtons()[0]);
  });

  // 【補足】前の質問に戻ったとき、自由入力の回答とそのフォーカスが復元されること。
  it('restores a custom answer and its focus when returning to a question', () => {
    render(undefined, multipleQuestionsRequest);
    act(() => optionButtons()[2]!.click());
    const input = container!.querySelector<HTMLInputElement>('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Purple');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    pressKey(input, 'Enter');
    const previous = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'previous')!;
    act(() => previous.click());

    const other = optionButtons()[2]!;
    expect(other.textContent).toBe('Purple');
    expect(other.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(other);
  });

  // 【補足】最後の質問で自由入力を Enter すると、全回答を送信すること。
  it('submits a custom answer with Enter on the last question', () => {
    render(undefined, multipleQuestionsRequest);
    pressKey(optionButtons()[0]!, 'Enter');
    act(() => optionButtons()[2]!.click());
    const input = container!.querySelector<HTMLInputElement>('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Medium');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    pressKey(input, 'Enter');

    expect(onConfirm).toHaveBeenCalledWith('req-multiple', 'submit', {
      '0': 'Red',
      '1': 'Medium',
    });
  });
});

// 【補足】複数選択（multiSelect）の質問を検証するグループ。
describe('AskUserQuestion multi-select', () => {
  // 【補足】質問・選択肢に id がある場合、onConfirm の第 4 引数（構造化回答）で選択肢 id と自由入力テキストを分けて渡しつつ、
  // 第 3 引数には従来形式（ラベルと自由入力を「, 」で連結した文字列）も残すこと（後方互換）。
  it('keeps selected option ids separate from custom text while retaining legacy answers', () => {
    const structuredRequest: PermissionRequest = {
      ...multiRequest,
      rawInput: {
        questions: [
          {
            id: 'notes',
            question: 'Pick options',
            header: 'Options',
            options: [
              { id: 'dry', label: 'Dry run', description: '' },
              { id: 'verbose', label: 'Verbose', description: '' },
            ],
            multiSelect: true,
          },
        ],
      },
    };
    render(undefined, structuredRequest);
    act(() => optionButtons()[0]!.click());
    act(() => optionButtons()[2]!.click());
    const input = container!.querySelector<HTMLInputElement>('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Verbose');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => submitButton()!.click());

    expect(onConfirm).toHaveBeenCalledWith(
      'req-multi',
      'submit',
      { '0': 'Dry run, Verbose' },
      [
        {
          questionId: 'notes',
          value: 'Dry run, Verbose',
          optionIds: ['dry'],
          text: 'Verbose',
        },
      ],
    );
  });

  // 【補足】ラベルが同じ選択肢や、id が別の選択肢のラベルと衝突する選択肢でも、それぞれ独立にオン/オフできること
  // （内部でラベルではなく位置や id で識別していることの確認）。
  it('toggles same-labelled and id-colliding options independently', () => {
    const duplicateLabels: PermissionRequest = {
      ...multiRequest,
      rawInput: {
        questions: [
          {
            id: 'q',
            question: 'Pick options',
            header: 'Options',
            options: [
              { id: 'one', label: 'Same, label', description: '' },
              { id: 'two', label: 'Same, label', description: 'duplicate' },
              { id: 'three', label: 'one', description: 'id collision' },
            ],
            multiSelect: true,
          },
        ],
      },
    };
    render(undefined, duplicateLabels);
    const options = optionButtons();
    act(() => options[0]!.click());
    act(() => options[1]!.click());
    act(() => options[2]!.click());
    expect(options[0]!.getAttribute('aria-pressed')).toBe('true');
    expect(options[1]!.getAttribute('aria-pressed')).toBe('true');
    expect(options[2]!.getAttribute('aria-pressed')).toBe('true');
    act(() => submitButton()!.click());
    expect(onConfirm).toHaveBeenCalledWith(
      'req-multi',
      'submit',
      { '0': 'Same, label, Same, label, one' },
      [
        {
          questionId: 'q',
          value: 'Same, label, Same, label, one',
          optionIds: ['one', 'two', 'three'],
        },
      ],
    );
  });

  // 【補足】選択肢の一部に id が無いなど識別子が不完全な場合は、構造化回答を付けず従来の 3 引数形式で送信すること。
  it('retains the legacy three-argument submission when identifiers are incomplete', () => {
    const partialIds: PermissionRequest = {
      ...request,
      rawInput: {
        questions: [
          {
            id: 'color',
            question: 'Pick a color',
            header: 'Color',
            options: [
              { id: 'red', label: 'Red', description: 'warm' },
              { label: 'Blue', description: 'cool' },
            ],
          },
        ],
      },
    };
    render(undefined, partialIds);
    act(() => submitButton()!.click());
    expect(onConfirm).toHaveBeenCalledWith('req-1', 'submit', {
      '0': 'Red',
    });
  });

  // 【補足】複数選択で空の「その他」行にフォーカスがあるときは「↑↓ move · Enter edit」と案内すること（select ではなく move）。
  it('describes moving when the empty custom row is focused', () => {
    render(undefined, multiRequest);
    pressKey(optionButtons()[0]!, 'End');

    expect(container!.textContent).toContain('↑↓ move · Enter edit');
    expect(container!.textContent).not.toContain('↑↓ select · Enter edit');
  });

  // 【補足】最後の質問が複数選択のときも、⌘/Ctrl+Enter を案内しないこと。
  it('does not advertise the global submit shortcut on a final multi-select question', () => {
    const requestWithMultiFinal: PermissionRequest = {
      ...multipleQuestionsRequest,
      rawInput: {
        questions: [
          ...(request.rawInput?.questions as NonNullable<
            PermissionRequest['rawInput']
          >['questions']),
          ...(multiRequest.rawInput?.questions as NonNullable<
            PermissionRequest['rawInput']
          >['questions']),
        ],
      },
    };
    render(undefined, requestWithMultiFinal);
    pressKey(optionButtons()[0]!, 'Enter');

    expect(container!.textContent).toContain(
      '↑↓ move · Space select/deselect · Enter select & submit',
    );
    expect(container!.textContent).not.toContain('⌘/Ctrl+Enter');
  });

  // 【補足】複数選択 1 問だけなら、Enter で「フォーカス中の選択肢を選んで送信」できること。
  it('submits a single multi-select question with Enter without advertising the global shortcut', () => {
    render(undefined, multiRequest);

    expect(container!.textContent).toContain(
      '↑↓ move · Space select/deselect · Enter select & submit',
    );
    expect(container!.textContent).not.toContain('⌘/Ctrl+Enter');
    pressKey(optionButtons()[0]!, 'Enter');

    expect(onConfirm).toHaveBeenCalledWith('req-multi', 'submit', {
      '0': 'Option A',
    });
  });

  // 【補足】複数選択は radiogroup ではなく group + トグルボタン（aria-pressed）の意味付けにし、初期状態では何も選ばず送信不可にすること。
  it('uses group + toggle-button semantics, not radiogroup', () => {
    render(undefined, multiRequest);
    const panel = container!.querySelector('[data-web-shell-ask-panel]')!;
    expect(panel.querySelector('[role="group"]')).not.toBeNull();
    expect(panel.querySelector('[role="radiogroup"]')).toBeNull();

    // Multi-select options are toggle buttons (aria-pressed), not radios.
    // 複数選択の選択肢はラジオではなくトグルボタン（aria-pressed）である。
    const opts = optionButtons();
    expect(opts[0]!.getAttribute('aria-pressed')).toBe('false');
    expect(opts[0]!.tabIndex).toBe(0);
    expect(submitButton()!.disabled).toBe(true);
    expect(opts[0]!.hasAttribute('aria-checked')).toBe(false);
    expect(opts[0]!.getAttribute('role')).not.toBe('radio');
  });

  // 【補足】複数選択の質問へ移動しても、先頭の選択肢を自動選択しないこと。
  it('does not select the first option when navigating to a multi-select question', () => {
    const requestWithMultiSecond: PermissionRequest = {
      ...multipleQuestionsRequest,
      rawInput: {
        questions: [
          ...(request.rawInput?.questions as NonNullable<
            PermissionRequest['rawInput']
          >['questions']),
          ...(multiRequest.rawInput?.questions as NonNullable<
            PermissionRequest['rawInput']
          >['questions']),
        ],
      },
    };
    render(undefined, requestWithMultiSecond);

    pressKey(optionButtons()[0]!, 'Enter');

    const opts = optionButtons();
    expect(opts[0]!.getAttribute('aria-pressed')).toBe('false');
    expect(opts[0]!.tabIndex).toBe(0);
    expect(submitButton()!.disabled).toBe(true);
  });

  // 【補足】選択肢のオン/オフを切り替えて、選ばれたものだけを連結して送信すること。
  it('toggles options and submits the joined selection', () => {
    render(undefined, multiRequest);
    const opts = optionButtons();
    expect(opts[0]!.getAttribute('aria-pressed')).toBe('false');
    expect(opts[1]!.getAttribute('aria-pressed')).toBe('false');

    // Toggle Option B on, then Option A on and off.
    // 選択肢 B をオンにし、次に選択肢 A をオン→オフにする。
    act(() => {
      opts[1]!.click();
    });
    expect(opts[1]!.getAttribute('aria-pressed')).toBe('true');
    act(() => {
      opts[0]!.click();
    });
    expect(opts[0]!.getAttribute('aria-pressed')).toBe('true');
    act(() => {
      opts[0]!.click();
    });
    expect(opts[0]!.getAttribute('aria-pressed')).toBe('false');

    // Submit → only Option B remains, joined into the answer.
    // 送信 → 選択肢 B だけが残り、回答として連結される。
    act(() => {
      submitButton()!.click();
    });
    expect(onConfirm).toHaveBeenCalledWith('req-multi', 'submit', {
      '0': 'Option B',
    });
  });

  // 【補足】通常の選択肢と自由入力を組み合わせて、入力欄の Enter で一緒に送信できること。
  it('submits regular and custom multi-select answers together with Enter', () => {
    render(undefined, multiRequest);
    act(() => optionButtons()[1]!.click());
    act(() => optionButtons()[3]!.click());
    const input = container!.querySelector<HTMLInputElement>('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Custom option');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    pressKey(input, 'Enter');

    expect(onConfirm).toHaveBeenCalledWith('req-multi', 'submit', {
      '0': 'Option B, Custom option',
    });
  });

  // 【補足】同じ選択肢を素早く 2 回クリックしたら選択が取り消されること（状態更新を関数形式で積み重ねている確認）。
  it('cancels a selection when the same option is clicked twice rapidly', () => {
    render(undefined, multiRequest);
    const optionB = optionButtons()[1]!;

    act(() => {
      optionB.click();
      optionB.click();
    });

    expect(optionB.getAttribute('aria-pressed')).toBe('false');
  });

  // 【補足】異なる選択肢を素早く連続クリックしても、それぞれの選択が失われないこと（古い状態で上書きしない）。
  it('preserves each selection when different options are clicked rapidly', () => {
    render(undefined, multiRequest);
    const options = optionButtons();

    act(() => {
      options[1]!.click();
      options[2]!.click();
    });

    expect(options[0]!.getAttribute('aria-pressed')).toBe('false');
    expect(options[1]!.getAttribute('aria-pressed')).toBe('true');
    expect(options[2]!.getAttribute('aria-pressed')).toBe('true');
  });

  // 【補足】マウス操作でフォーカスが移っても、複数選択の状態（どれが選ばれているか）とは独立に扱うこと。
  it('keeps mouse focus changes separate from multi-select state', () => {
    render(undefined, multiRequest);
    const options = optionButtons();

    act(() => {
      options[1]!.focus();
      options[1]!.click();
    });
    act(() => {
      options[2]!.focus();
      options[2]!.click();
    });

    expect(options[1]!.getAttribute('aria-pressed')).toBe('true');
    expect(options[2]!.getAttribute('aria-pressed')).toBe('true');

    act(() => {
      options[1]!.focus();
      options[1]!.click();
    });

    expect(options[1]!.getAttribute('aria-pressed')).toBe('false');
    expect(options[2]!.getAttribute('aria-pressed')).toBe('true');
  });

  // 【補足】既に選択済みの選択肢で Enter を押すと、選択を外さずに次の質問へ進むこと。
  it('uses Enter to advance without toggling the selected option', () => {
    const requestWithNextQuestion: PermissionRequest = {
      ...multipleQuestionsRequest,
      rawInput: {
        questions: [
          ...(multiRequest.rawInput?.questions as NonNullable<
            PermissionRequest['rawInput']
          >['questions']),
          ...(request.rawInput?.questions as NonNullable<
            PermissionRequest['rawInput']
          >['questions']),
        ],
      },
    };
    render(undefined, requestWithNextQuestion);
    const first = optionButtons()[0]!;
    expect(first.getAttribute('aria-pressed')).toBe('false');

    act(() => first.click());
    expect(first.getAttribute('aria-pressed')).toBe('true');

    pressKey(first, 'Enter');

    expect(container!.textContent).toContain('Pick a color');
    const previous = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'previous')!;
    act(() => previous.click());
    expect(optionButtons()[0]!.getAttribute('aria-pressed')).toBe('true');
  });

  // 【補足】未選択の選択肢で Enter を押すと、選択してから次の質問へ進むこと（ヒントも「Enter select & next」）。
  it('selects an unselected option with Enter before advancing', () => {
    const requestWithNextQuestion: PermissionRequest = {
      ...multipleQuestionsRequest,
      rawInput: {
        questions: [
          ...(multiRequest.rawInput?.questions as NonNullable<
            PermissionRequest['rawInput']
          >['questions']),
          ...(request.rawInput?.questions as NonNullable<
            PermissionRequest['rawInput']
          >['questions']),
        ],
      },
    };
    render(undefined, requestWithNextQuestion);

    expect(container!.textContent).toContain(
      '↑↓ move · Space select/deselect · Enter select & next',
    );
    expect(container!.textContent).not.toContain('⌘/Ctrl+Enter');
    expect(container!.textContent).not.toContain('Esc ignore');
    expect(optionButtons()[0]!.getAttribute('aria-pressed')).toBe('false');

    pressKey(optionButtons()[0]!, 'Enter');

    expect(container!.textContent).toContain('Pick a color');
    const previous = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'previous')!;
    act(() => previous.click());
    expect(optionButtons()[0]!.getAttribute('aria-pressed')).toBe('true');
  });

  // 【補足】前の質問が未回答のまま最後の質問で Enter を押しても、選択はするが送信はしないこと。
  it('does not submit from the final question when an earlier answer is missing', () => {
    const requestWithMultiFinal: PermissionRequest = {
      ...multipleQuestionsRequest,
      rawInput: {
        questions: [
          ...(request.rawInput?.questions as NonNullable<
            PermissionRequest['rawInput']
          >['questions']),
          ...(multiRequest.rawInput?.questions as NonNullable<
            PermissionRequest['rawInput']
          >['questions']),
        ],
      },
    };
    render(undefined, requestWithMultiFinal);

    pressKey(optionButtons()[0]!, 'End');
    act(() => {
      Array.from(container!.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent === 'next')!
        .click();
    });
    pressKey(optionButtons()[0]!, 'Enter');

    expect(optionButtons()[0]!.getAttribute('aria-pressed')).toBe('true');
    expect(onConfirm).not.toHaveBeenCalled();
    expect(submitButton()!.disabled).toBe(true);
  });
});

// 【補足】ブラウザ通知（Notification API）のヘルプがホバーで開いている状態を作るヘルパー。
// 1. isSecureContext と Notification を stubGlobal で偽装（通知が許可済みの状態）
// 2. BrowserTurnNotifications で包んで描画し、選択肢にフォーカス
// 3. 通知ベルボタンに pointerover を送ってヘルプのポップオーバーを開く
// 以降のテストでは、このヘルプ表示中のキー操作が質問パネルへ誤って伝わらないことを検証する。
function renderNotificationQuestion() {
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal(
    'Notification',
    Object.assign(vi.fn(), { permission: 'granted' }),
  );
  render();
  act(() =>
    root!.render(
      <I18nProvider language="en">
        <BrowserTurnNotifications language="en">
          <AskUserQuestion
            request={request}
            onConfirm={onConfirm}
            onError={onError}
          />
        </BrowserTurnNotifications>
      </I18nProvider>,
    ),
  );
  const option = optionButtons()[0];
  act(() => option.focus());
  const bell = container!.querySelector<HTMLButtonElement>(
    '[aria-label="Task notifications"]',
  )!;
  act(() =>
    bell.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })),
  );
  return { bell, option };
}

// 【補足】ホバーで通知ヘルプが開いている間、Escape は質問のキャンセルではなくヘルプを閉じるだけ、
// Ctrl+Enter は送信しない（ヘルプも閉じない）こと。どちらもフォーカスは選択肢に残る。
it.each(['Escape', 'Control+Enter'])(
  'isolates %s from the focused question under hover-opened notification help',
  (key) => {
    const { option } = renderNotificationQuestion();
    expect(document.activeElement).toBe(option);
    expect(
      document.querySelector('[data-web-shell-notification-help]'),
    ).not.toBeNull();
    pressKey(option, key === 'Escape' ? 'Escape' : 'Enter', {
      cancelable: true,
      ctrlKey: key === 'Control+Enter',
    });
    expect(onConfirm).not.toHaveBeenCalled();
    if (key === 'Escape') {
      expect(
        document.querySelector('[data-web-shell-notification-help]'),
      ).toBeNull();
      expect(document.activeElement).toBe(option);
    } else {
      expect(
        document.querySelector('[data-web-shell-notification-help]'),
      ).not.toBeNull();
      expect(document.activeElement).toBe(option);
    }
  },
);

// 【補足】通知ヘルプが開いていても、矢印キーのナビゲーションと折りたたみボタン（Enter/Space）は通常どおり使えること。
it('preserves navigation and collapse controls under hover-opened notification help', () => {
  const { bell, option } = renderNotificationQuestion();
  pressKey(option, 'ArrowDown', { cancelable: true });
  expect(document.activeElement).toBe(optionButtons()[1]);
  const collapse = container!.querySelector<HTMLButtonElement>(
    '[aria-label="Collapse"]',
  )!;
  act(() => collapse.focus());
  act(() =>
    bell.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })),
  );
  expect(
    document.querySelector('[data-web-shell-notification-help]'),
  ).not.toBeNull();
  for (const key of ['Enter', ' ']) {
    expect(pressKey(collapse, key, { cancelable: true }).defaultPrevented).toBe(
      false,
    );
  }
  act(() => collapse.click());
  expect(collapse.getAttribute('aria-expanded')).toBe('false');
  expect(onConfirm).not.toHaveBeenCalled();
});

// 【補足】通知ヘルプ表示中でも自由入力欄ではスペースを入力でき、修飾キー+Enter による送信だけは止めること。
// .at(-1) は配列の末尾要素を取る（ここでは「その他」トリガー）。
it('allows spaces in a custom answer while blocking modifier-Enter under hover-opened help', () => {
  const { bell, option } = renderNotificationQuestion();
  pressKey(option, 'Escape', { cancelable: true });
  act(() => optionButtons().at(-1)!.click());
  const input = container!.querySelector<HTMLInputElement>('input')!;
  act(() => input.focus());
  act(() =>
    bell.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })),
  );
  expect(pressKey(input, ' ', { cancelable: true }).defaultPrevented).toBe(
    false,
  );
  expect(
    pressKey(input, 'Enter', { ctrlKey: true, cancelable: true })
      .defaultPrevented,
  ).toBe(true);
  expect(onConfirm).not.toHaveBeenCalled();
});

// 【補足】「詳細を尋ねる」（Ask for details）ボタンを検証するグループ。質問に答える前に、
// 質問の意味を説明するサイドタスクを開くための機能（ホストが onAskDetails を渡したときだけ表示）。
describe('ask-for-details action', () => {
  function detailsButton(): HTMLButtonElement | null {
    return (
      Array.from(container!.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent === 'Ask for details',
      ) ?? null
    );
  }

  // 【補足】ホストがコールバックを渡さなければボタンを出さないこと。
  it('stays hidden when the host provides no details callback', () => {
    render();
    expect(detailsButton()).toBeNull();
  });

  // 【補足】ボタンを押すとサイドタスクを開くだけで、質問には回答しない（onConfirm を呼ばず、送信も可能なまま）こと。
  it('opens the details side task without answering the question', () => {
    const onAskDetails = vi.fn();
    render(undefined, request, onAskDetails);
    const button = detailsButton();
    expect(button).not.toBeNull();
    expect(button!.title).toBe(
      'Open a side task that explains this question before you answer',
    );

    act(() => button!.click());

    expect(onAskDetails).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(submitButton()!.disabled).toBe(false);
  });

  // 【補足】このボタンは選択肢グループに含めず、数字ショートカットの影響も受けない（ボタン上で数字を押しても回答が変わらない）こと。
  it('stays out of the option group and its digit shortcuts', () => {
    const onAskDetails = vi.fn();
    render(undefined, request, onAskDetails);
    const button = detailsButton()!;
    expect(optionButtons()).not.toContain(button);

    // Move the committed answer off the default (option 0) so a leaked digit
    // would observably rewrite it; asserting option 0 stays selected otherwise
    // passes even when the digit leaks, because '1' maps to the default.
    // 確定済みの回答を既定値（選択肢 0）から動かしておく。こうすると、数字キーが漏れた場合に回答の書き換えとして観測できる。
    // 「選択肢 0 が選ばれたまま」と確認するだけでは、'1' が既定値に対応するため、数字が漏れていてもテストが通ってしまう。
    const opts = optionButtons();
    act(() => opts[0]!.focus());
    pressKey(opts[0]!, 'ArrowDown'); // Red -> Blue （赤から青へ）
    expect(optionButtons()[0]!.getAttribute('aria-checked')).toBe('false');

    act(() => button.focus());
    pressKey(button, '1', { cancelable: true });

    expect(onAskDetails).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
    // The digit did not leak into the option group's shortcuts: the committed
    // answer is still Blue, not reset to option 0.
    // 数字は選択肢グループのショートカットに漏れていない: 確定済みの回答は青のままで、選択肢 0 には戻っていない。
    expect(optionButtons()[0]!.getAttribute('aria-checked')).toBe('false');
    expect(optionButtons()[1]!.getAttribute('aria-checked')).toBe('true');
  });

  // 【補足】送信中はこのボタンも無効化すること。
  it('is disabled while a submission is in flight', async () => {
    const pending = deferred<boolean>();
    onConfirm.mockReturnValue(pending.promise);
    const onAskDetails = vi.fn();
    render(undefined, request, onAskDetails);

    act(() => submitButton()!.click());
    expect(detailsButton()!.disabled).toBe(true);

    await act(async () => {
      pending.resolve(true);
      await pending.promise;
    });
    expect(onAskDetails).not.toHaveBeenCalled();
  });
});

// 【補足】「管理（managed）質問」との契約の一致を検証するグループ。デーモン経由の管理された質問は
// required / allowText / multilineText / maxTextLength などの追加属性を持ち、reject 用オプションが無い場合もある。
// 【推測】別クライアント（CLI など）の質問 UI と同じ振る舞いを保証する目的（"parity"）。
describe('managed question contract parity', () => {
  function ignoreButton(): HTMLButtonElement | null {
    return (
      Array.from(container!.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent === 'Ignore',
      ) ?? null
    );
  }

  function nextButton(): HTMLButtonElement {
    return Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent === 'next')!;
  }

  // 【補足】送信オプションだけで、キャンセル（reject）オプションが無い管理質問用の options。
  const managedOnlyOptions: PermissionRequest['options'] = [
    { id: 'submit', label: 'Submit', kind: 'allow_once' },
  ];

  // 【補足】reject オプションが無ければ「無視」ボタンを出さず、Escape も何もしない（preventDefault もしない）こと。
  it('hides the Ignore button and ignores Escape when no reject option exists', () => {
    render(undefined, {
      ...request,
      options: managedOnlyOptions,
    });
    expect(ignoreButton()).toBeNull();
    const ev = pressKey(optionButtons()[0]!, 'Escape', { cancelable: true });
    expect(ev.defaultPrevented).toBe(false);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  // 【補足】任意（required: false）の単一選択について、以下をまとめて検証する:
  // - 先頭の選択肢を自動選択しない / クリックで選択、再クリックで解除できる
  // - 矢印キーはフォーカスを動かすだけで選択を作らない
  // - 必須で allowText: false の質問は先頭を自動選択し、「その他」行を出さない
  // - 未回答の任意質問は構造化回答（第 4 引数）から省く
  it('leaves optional single-select unselected, supports click-to-clear, arrow focus without commit, and omits unanswered optional entries from structured answers', () => {
    const req: PermissionRequest = {
      id: 'req-opt',
      content: [],
      options: managedOnlyOptions,
      rawInput: {
        questions: [
          {
            id: 'q1',
            question: 'Optional single choice',
            header: 'q1',
            required: false,
            allowText: true,
            options: [
              { id: 'a', label: 'Alpha', description: '' },
              { id: 'b', label: 'Beta', description: '' },
            ],
          },
          {
            id: 'q2',
            question: 'Required strict choice',
            header: 'q2',
            required: true,
            allowText: false,
            options: [
              { id: 'x', label: 'X', description: '' },
              { id: 'y', label: 'Y', description: '' },
            ],
          },
        ],
      },
    };
    render(true, req);
    // Optional Q1 must NOT auto-select option 0.
    // 任意の Q1 では選択肢 0 を自動選択してはならない。
    expect(optionButtons()[0]!.getAttribute('aria-checked')).toBe('false');
    expect(optionButtons()[1]!.getAttribute('aria-checked')).toBe('false');
    // Required Q2 is not yet answered, so submit stays disabled.
    // 必須の Q2 がまだ未回答なので、送信は無効のまま。
    expect(submitButton()!.disabled).toBe(true);

    // ArrowDown moves roving focus only — does NOT fabricate a selection.
    // ArrowDown はロービングフォーカスを動かすだけ — 選択をでっち上げない。
    act(() => optionButtons()[0]!.focus());
    pressKey(optionButtons()[0]!, 'ArrowDown', { cancelable: true });
    expect(document.activeElement).toBe(optionButtons()[1]);
    expect(optionButtons()[1]!.getAttribute('aria-checked')).toBe('false');

    // Click selects and a second click clears the optional single-select.
    // クリックで選択し、2 回目のクリックで任意の単一選択を解除する。
    act(() => optionButtons()[1]!.click());
    expect(optionButtons()[1]!.getAttribute('aria-checked')).toBe('true');
    act(() => optionButtons()[1]!.click());
    expect(optionButtons()[1]!.getAttribute('aria-checked')).toBe('false');

    // Visit Q2 (required, allowText: false): auto-selects X, hides custom row.
    // Q2（必須、allowText: false）へ移動: X を自動選択し、自由入力の行を隠す。
    act(() => nextButton().click());
    expect(optionButtons()).toHaveLength(2);
    expect(optionButtons()[0]!.getAttribute('aria-checked')).toBe('true');
    expect(submitButton()!.disabled).toBe(false);

    // Submit with Q1 skipped: structured answers omit unanswered optional Q1.
    // Q1 を飛ばして送信: 構造化回答は未回答の任意質問 Q1 を省く。
    act(() => submitButton()!.click());
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
      'req-opt',
      'submit',
      { '0': '', '1': 'X' },
      [{ questionId: 'q2', value: 'X', optionIds: ['x'] }],
    );
  });

  // 【補足】任意の単一選択が最後の質問のとき、フォーカス中の選択肢で Enter を押すと、その選択肢を確定して送信すること。
  // 状態更新の遅れ（stale state）で、確定前の古い回答が送られないことを確認する。
  it('commits focused option on Enter for optional single-select without stale-state lag on the final question', () => {
    const req: PermissionRequest = {
      id: 'req-opt-enter',
      content: [],
      options: managedOnlyOptions,
      rawInput: {
        questions: [
          {
            id: 'q1',
            question: 'Optional single',
            header: 'q1',
            required: false,
            allowText: false,
            options: [
              { id: 'a', label: 'Alpha', description: '' },
              { id: 'b', label: 'Beta', description: '' },
            ],
          },
        ],
      },
    };
    render(true, req);
    expect(submitButton()!.disabled).toBe(false);
    act(() => optionButtons()[0]!.focus());
    pressKey(optionButtons()[0]!, 'ArrowDown', { cancelable: true });
    expect(optionButtons()[1]!.getAttribute('aria-checked')).toBe('false');
    pressKey(optionButtons()[1]!, 'Enter', { cancelable: true });
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
      'req-opt-enter',
      'submit',
      { '0': 'Beta' },
      [{ questionId: 'q1', value: 'Beta', optionIds: ['b'] }],
    );
  });

  // 【補足】allowText: false の質問では、自由入力行の描画・End/矢印キーの巡回・数字ショートカットのいずれでも
  // 「その他」が現れないこと。
  it('enforces allowText: false across rendering, Arrow/End wrapping, and digit shortcuts', () => {
    const req: PermissionRequest = {
      id: 'req-no-text',
      content: [],
      options: managedOnlyOptions,
      rawInput: {
        questions: [
          {
            id: 'strict',
            question: 'Choose strictly',
            header: 'strict',
            required: true,
            allowText: false,
            options: [
              { id: 'one', label: 'One', description: '' },
              { id: 'two', label: 'Two', description: '' },
            ],
          },
        ],
      },
    };
    render(true, req);
    const opts = optionButtons();
    expect(opts).toHaveLength(2);
    expect(container!.querySelector('input')).toBeNull();

    // End lands on the last real option (index 1), not a non-existent custom row.
    // End は存在しない自由入力行ではなく、最後の実在する選択肢（添字 1）に着地する。
    pressKey(opts[0]!, 'End', { cancelable: true });
    expect(document.activeElement).toBe(opts[1]);
    // ArrowDown wraps back to index 0.
    // ArrowDown で添字 0 に巻き戻る。
    pressKey(opts[1]!, 'ArrowDown', { cancelable: true });
    expect(document.activeElement).toBe(opts[0]);
    // Digit '3' is out of bounds and does not open an input.
    // 数字 '3' は範囲外なので、入力欄を開かない。
    const ev = pressKey(opts[0]!, '3', { cancelable: true });
    expect(ev.defaultPrevented).toBe(false);
    expect(container!.querySelector('input')).toBeNull();
  });

  // 【補足】選択肢が空の質問を安全に扱えること:
  // - allowText: true なら自由入力だけの質問になり、maxTextLength が入力欄の maxLength に反映される
  // - allowText: false で選択肢も空という防御的なケースでも、キー操作で例外（NaN による計算破綻など）にならない
  it('handles empty-option questions safely for both allowText: true (text-only) and allowText: false', () => {
    const textOnlyReq: PermissionRequest = {
      id: 'req-text-only',
      content: [],
      options: managedOnlyOptions,
      rawInput: {
        questions: [
          {
            id: 'free',
            question: 'Write a note',
            header: 'free',
            required: true,
            allowText: true,
            maxTextLength: 8192,
            options: [],
          },
        ],
      },
    };
    render(true, textOnlyReq);
    expect(optionButtons()).toHaveLength(1);
    expect(document.activeElement).toBe(optionButtons()[0]);
    expect(submitButton()!.disabled).toBe(true);

    act(() => optionButtons()[0]!.click());
    const input = container!.querySelector<HTMLInputElement>('input')!;
    expect(input).not.toBeNull();
    expect(input.maxLength).toBe(8192);
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Only text');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(submitButton()!.disabled).toBe(false);
    act(() => submitButton()!.click());
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
      'req-text-only',
      'submit',
      { '0': 'Only text' },
      [{ questionId: 'free', value: 'Only text', text: 'Only text' }],
    );

    // Defensive empty question (options: [] and allowText: false): no NaN crash.
    // 防御的な空の質問（options: [] かつ allowText: false）: NaN によるクラッシュが起きないこと。
    onConfirm.mockClear();
    rerender(true, {
      id: 'req-empty-strict',
      content: [],
      options: managedOnlyOptions,
      rawInput: {
        questions: [
          {
            id: 'empty',
            question: 'No choices',
            header: 'empty',
            required: false,
            allowText: false,
            options: [],
          },
        ],
      },
    });
    expect(optionButtons()).toHaveLength(0);
    const panel = container!.querySelector('[data-web-shell-ask-panel]')!;
    expect(() => {
      pressKey(panel, 'ArrowDown', { cancelable: true });
      pressKey(panel, 'End', { cancelable: true });
    }).not.toThrow();
  });

  // 【補足】disabled=true（読み取り専用の表示など）では回答とショートカットをすべて無効にしつつ、
  // 質問間の移動だけは許して内容を確認できるようにすること。
  it('disables answering and keyboard shortcuts when disabled is true while keeping question navigation inspectable', () => {
    render(true, multipleQuestionsRequest, undefined, true);
    expect(submitButton()!.disabled).toBe(true);
    expect(ignoreButton()!.disabled).toBe(true);
    for (const button of optionButtons()) {
      expect(button.disabled).toBe(true);
    }

    const panel = container!.querySelector('[data-web-shell-ask-panel]')!;
    pressKey(panel, 'Enter', { ctrlKey: true, cancelable: true });
    pressKey(panel, 'Escape', { cancelable: true });
    pressKey(optionButtons()[0]!, '2', { cancelable: true });
    pressKey(optionButtons()[0]!, 'Enter', { cancelable: true });
    expect(onConfirm).not.toHaveBeenCalled();

    // Navigating to Q2 stays available so a read-only viewer can inspect all questions.
    // Q2 への移動は可能なままにして、読み取り専用の閲覧者がすべての質問を確認できるようにする。
    expect(nextButton().disabled).toBe(false);
    act(() => nextButton().click());
    expect(container!.textContent).toContain('Pick a size');
    expect(onConfirm).not.toHaveBeenCalled();
  });

  // 【補足】下書き（initialDraft）からの復元と、変更通知（onDraftChange）を検証する。
  // 下書きは { 質問id: { optionIds, text } } の形で、ページ再読み込みなどの後に入力途中の状態を戻すためのもの。
  // 1. 復元した自由入力テキストがある場合、必須単一選択でも先頭を自動選択しない
  // 2. 未知の選択肢 id（'unknown-id'）は無視し、順序は選択肢の並び順に正規化される
  // 3. マウントや再描画だけでは onDraftChange を呼ばず、ユーザーが編集したときだけ通知する
  // StrictMode（開発時に effect を二重実行して副作用の問題をあぶり出す React の仕組み）で包み、二重実行でも余計な通知が出ないことも確かめている。
  it('hydrates initialDraft without auto-selecting option 0 over custom text and emits onDraftChange only after user edits', () => {
    const req: PermissionRequest = {
      id: 'req-draft',
      content: [],
      options: managedOnlyOptions,
      rawInput: {
        questions: [
          {
            id: 'q1',
            question: 'Choose the library',
            header: 'q1',
            required: true,
            multiSelect: false,
            allowText: true,
            options: [
              { id: 'q1o1', label: 'Same, label', description: 'First' },
              { id: 'q1o2', label: 'Same, label', description: 'Second' },
            ],
          },
          {
            id: 'q2',
            question: 'Choose features',
            header: 'q2',
            required: true,
            multiSelect: true,
            allowText: true,
            options: [
              { id: 'q2o1', label: 'Read, write', description: '' },
              { id: 'q2o2', label: 'Search', description: '' },
            ],
          },
        ],
      },
    };
    const drafts: AskUserQuestionDraft[] = [];
    const initialDraft: AskUserQuestionDraft = {
      q1: { optionIds: [], text: '  A different library  ' },
      q2: { optionIds: ['q2o2', 'unknown-id', 'q2o1'], text: 'also: extra' },
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderWithDraft = (inlineDraft?: AskUserQuestionDraft) => {
      act(() =>
        root!.render(
          <StrictMode>
            <I18nProvider language="en">
              <AskUserQuestion
                request={req}
                onConfirm={onConfirm}
                onError={onError}
                keyboardActive={false}
                initialDraft={inlineDraft}
                onDraftChange={(next) => drafts.push(next)}
              />
            </I18nProvider>
          </StrictMode>,
        ),
      );
    };
    renderWithDraft(initialDraft);
    // Passive mount must NOT emit onDraftChange (even with inline callback).
    // 受け身のマウントでは onDraftChange を発行してはならない（インラインのコールバックであっても）。
    expect(drafts).toEqual([]);
    // Hydrated custom text suppresses auto-select of option 0 on required single-select.
    // 復元した自由入力テキストがあると、必須単一選択での選択肢 0 の自動選択が抑止される。
    expect(optionButtons()[0]!.getAttribute('aria-checked')).toBe('false');
    expect(optionButtons()[1]!.getAttribute('aria-checked')).toBe('false');
    expect(optionButtons()[2]!.getAttribute('aria-checked')).toBe('true');
    expect(optionButtons()[2]!.textContent).toBe('  A different library  ');
    // Both questions are already answered by the hydrated draft -> Submit enabled.
    // 復元された下書きで両方の質問がすでに回答済み → 送信が有効。
    expect(submitButton()!.disabled).toBe(false);

    // Inline callback rerender with no user edits must stay silent.
    // ユーザーの編集なしでインラインのコールバックを伴う再描画をしても、通知は出ない。
    renderWithDraft(initialDraft);
    expect(drafts).toEqual([]);

    // User selects option 1 on Q1 -> clears custom text and emits updated draft.
    // ユーザーが Q1 で選択肢 1 を選ぶ → 自由入力テキストが消え、更新後の下書きが通知される。
    act(() => optionButtons()[1]!.click());
    expect(drafts.at(-1)).toEqual({
      q1: { optionIds: ['q1o2'], text: '' },
      q2: { optionIds: ['q2o1', 'q2o2'], text: 'also: extra' },
    });

    // Submitting emits exact restored + edited structured answers.
    // 送信すると、復元＋編集後の構造化回答が正確に渡される。
    act(() => submitButton()!.click());
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
      'req-draft',
      'submit',
      { '0': 'Same, label', '1': 'Search, Read, write, also: extra' },
      [
        { questionId: 'q1', value: 'Same, label', optionIds: ['q1o2'] },
        {
          questionId: 'q2',
          value: 'Search, Read, write, also: extra',
          optionIds: ['q2o2', 'q2o1'],
          text: 'also: extra',
        },
      ],
    );
  });

  // 【補足】submitDisabled=true のときは送信だけを止め、選択肢や自由入力の編集はできること
  // （例: 入力が文字数上限を超えている間は送信を止めつつ、ユーザーが文章を短くできるようにする）。
  it('blocks only submission when submitDisabled is true while keeping options and custom input editable', () => {
    const req: PermissionRequest = {
      id: 'req-submit-blocked',
      content: [],
      options: managedOnlyOptions,
      rawInput: {
        questions: [
          {
            id: 'q1',
            question: 'Write a note',
            header: 'q1',
            required: true,
            multiSelect: false,
            allowText: true,
            options: [{ id: 'a', label: 'Alpha', description: '' }],
          },
        ],
      },
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root!.render(
        <I18nProvider language="en">
          <AskUserQuestion
            request={req}
            onConfirm={onConfirm}
            onError={onError}
            submitDisabled
          />
        </I18nProvider>,
      ),
    );
    expect(submitButton()!.disabled).toBe(true);
    // Options and custom row remain editable so user can shorten over-limit text.
    // 選択肢と自由入力の行は編集可能なまま残し、ユーザーが上限超過のテキストを短くできるようにする。
    expect(optionButtons()[0]!.disabled).toBe(false);
    expect(optionButtons()[1]!.disabled).toBe(false);

    // Ctrl+Enter and Enter on final question must not submit while submitDisabled.
    // submitDisabled の間は、Ctrl+Enter も最後の質問での Enter も送信してはならない。
    const panel = container!.querySelector('[data-web-shell-ask-panel]')!;
    pressKey(panel, 'Enter', { ctrlKey: true, cancelable: true });
    pressKey(optionButtons()[0]!, 'Enter', { cancelable: true });
    expect(onConfirm).not.toHaveBeenCalled();

    // Opening and editing the custom input still works while submitDisabled.
    // submitDisabled の間も、自由入力欄を開いて編集することはできる。
    act(() => optionButtons()[1]!.click());
    const input = container!.querySelector<HTMLInputElement>('input')!;
    expect(input).not.toBeNull();
    expect(input.disabled).toBe(false);
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Shortened');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(input.value).toBe('Shortened');
    expect(onConfirm).not.toHaveBeenCalled();
  });

  // 【補足】複数行の自由入力の扱いを一連の流れで検証する:
  // 1. 改行を含む下書きを復元すると、input ではなく textarea を使い改行を保つ（Shift+Enter は送信しない）
  // 2. 編集内容の改行が onDraftChange に保たれる
  // 3. 同じインスタンスに新しい request.id を渡すと新しい下書きで初期化される（リセット用 useEffect の経路）
  // 4. 編集中に改行を消しても textarea のまま（編集途中で要素が入れ替わってフォーカスを失わない）
  // 5. textarea では素の Enter で送信
  // 6. 複数行指定も改行も無い質問は input のままで、Shift+Enter でも送信する（従来の挙動との一致）
  it('preserves multi-line custom answers across draft hydration, editing, Shift+Enter, and in-place request updates', () => {
    const req1: PermissionRequest = {
      id: 'req-ml-1',
      content: [],
      options: managedOnlyOptions,
      rawInput: {
        questions: [
          {
            id: 'q1',
            question: 'Explain details',
            header: 'q1',
            required: true,
            multiSelect: false,
            allowText: true,
            multilineText: true,
            options: [{ id: 'a', label: 'Alpha', description: '' }],
          },
        ],
      },
    };
    const req2: PermissionRequest = {
      id: 'req-ml-2',
      content: [],
      options: managedOnlyOptions,
      rawInput: {
        questions: [
          {
            id: 'q2',
            question: 'Second request',
            header: 'q2',
            required: true,
            multiSelect: false,
            allowText: true,
            options: [{ id: 'b', label: 'Beta', description: '' }],
          },
        ],
      },
    };
    const drafts: AskUserQuestionDraft[] = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderReq = (
      req: PermissionRequest,
      draft?: AskUserQuestionDraft,
    ) => {
      act(() =>
        root!.render(
          <StrictMode>
            <I18nProvider language="en">
              <AskUserQuestion
                request={req}
                onConfirm={onConfirm}
                onError={onError}
                keyboardActive={false}
                initialDraft={draft}
                onDraftChange={(next) => drafts.push(next)}
              />
            </I18nProvider>
          </StrictMode>,
        ),
      );
    };

    renderReq(req1, { q1: { optionIds: [], text: 'line1\nline2' } });
    // Opening the restored draft uses a textarea and preserves the newline.
    // 復元した下書きを開くと textarea が使われ、改行が保たれる。
    act(() => optionButtons()[1]!.click());
    const textarea = container!.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(textarea).not.toBeNull();
    expect(textarea.value).toBe('line1\nline2');
    // Shift+Enter does NOT submit the form.
    // Shift+Enter ではフォームを送信しない。
    pressKey(textarea, 'Enter', { shiftKey: true, cancelable: true });
    expect(onConfirm).not.toHaveBeenCalled();

    // Editing preserves existing and new line breaks in onDraftChange.
    // 編集しても、既存の改行と新しい改行が onDraftChange の中で保たれる。
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set?.call(textarea, 'line1\nline2\nline3');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(drafts.at(-1)).toEqual({
      q1: { optionIds: [], text: 'line1\nline2\nline3' },
    });

    // Rerendering the SAME mounted instance with a new request.id hydrates the new initialDraft
    // (exercises the reset useEffect path) and still uses textarea when the draft has a newline
    // even if multilineText is omitted.
    // マウント済みの「同じ」インスタンスに新しい request.id で再描画すると、新しい initialDraft で初期化される
    // （リセット用 useEffect の経路を通る）。下書きに改行があれば、multilineText が省略されていても textarea を使う。
    renderReq(req2, { q2: { optionIds: [], text: 'next1\nnext2' } });
    expect(optionButtons()[0]!.getAttribute('aria-checked')).toBe('false');
    expect(optionButtons()[1]!.textContent).toBe('next1\nnext2');
    act(() => optionButtons()[1]!.click());
    const textarea2 =
      container!.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(textarea2).not.toBeNull();
    expect(textarea2.value).toBe('next1\nnext2');
    // Deleting the newline while editing must NOT unmount the textarea mid-edit.
    // 編集中に改行を削除しても、編集の途中で textarea をアンマウントしてはならない。
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set?.call(textarea2, 'single-line-now');
      textarea2.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container!.querySelector('textarea')).toBe(textarea2);
    // Restore multi-line text and submit with bare Enter.
    // 複数行のテキストに戻し、修飾キーなしの Enter で送信する。
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set?.call(textarea2, 'next1\nnext2');
      textarea2.dispatchEvent(new Event('input', { bubbles: true }));
    });
    pressKey(textarea2, 'Enter', { cancelable: true });
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
      'req-ml-2',
      'submit',
      { '0': 'next1\nnext2' },
      [{ questionId: 'q2', value: 'next1\nnext2', text: 'next1\nnext2' }],
    );

    // Single-line daemon questions (no multilineText, no newline) keep <input>
    // and preserve Shift+Enter submission parity.
    // 単一行のデーモン質問（multilineText なし、改行なし）は <input> のままで、Shift+Enter による送信の挙動も従来と一致させる。
    onConfirm.mockClear();
    renderReq(
      {
        ...req2,
        id: 'req-single-line-shift-enter',
      },
      undefined,
    );
    act(() => optionButtons()[1]!.click());
    const singleInput = container!.querySelector<HTMLInputElement>('input')!;
    expect(singleInput).not.toBeNull();
    expect(container!.querySelector('textarea')).toBeNull();
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(singleInput, 'single line answer');
      singleInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    pressKey(singleInput, 'Enter', { shiftKey: true, cancelable: true });
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
      'req-single-line-shift-enter',
      'submit',
      { '0': 'single line answer' },
      [
        {
          questionId: 'q2',
          value: 'single line answer',
          text: 'single line answer',
        },
      ],
    );
  });
});
