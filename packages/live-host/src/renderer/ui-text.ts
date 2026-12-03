// 【補足】このファイルの役割: UI 文言の多言語化（i18n）ヘルパー。要素にメッセージキーを data 属性で覚えさせ、
// 言語切替時に localizeUi() で一括して文言を差し替える仕組み。文言辞書は @qwen-code/qwen-live/i18n の liveText()。
// src/renderer/live-view.ts・settings-panel.ts・memory-panel.ts・subagents-view.ts から使われる。
import {
  liveText,
  type LiveLanguage,
  type LiveMessageKey,
} from '@qwen-code/qwen-live/i18n';

// 【補足】要素の表示テキストを多言語化対象にする。data-live-text にキーを保存し、初期値は英語で入れる。
// ジェネリクス <T extends HTMLElement> で渡した要素の具体型（HTMLButtonElement など）のまま返すので、
// `uiText(document.createElement('button'), key)` のようにチェーンして使える。
export function uiText<T extends HTMLElement>(
  element: T,
  key: LiveMessageKey,
): T {
  element.dataset.liveText = key;
  element.textContent = liveText('en', key);
  return element;
}

// 【補足】アイコンボタン等の aria-label（スクリーンリーダー用）と title（ツールチップ）を多言語化対象にする。
export function uiLabel<T extends HTMLElement>(
  element: T,
  key: LiveMessageKey,
): T {
  element.dataset.liveLabel = key;
  element.setAttribute('aria-label', liveText('en', key));
  element.title = liveText('en', key);
  return element;
}

// 【補足】element 配下の data-live-text / data-live-label を持つ要素の文言を指定言語に差し替える。
// 値が変わる場合だけ書き換え、不要な DOM 変更（preload の MutationObserver 発火など）を避ける。
export function localizeUi(element: HTMLElement, language: LiveLanguage): void {
  for (const child of element.querySelectorAll<HTMLElement>(
    '[data-live-text]',
  )) {
    const value = liveText(language, child.dataset.liveText as LiveMessageKey);
    if (child.textContent !== value) child.textContent = value;
  }
  for (const child of element.querySelectorAll<HTMLElement>(
    '[data-live-label]',
  )) {
    const value = liveText(language, child.dataset.liveLabel as LiveMessageKey);
    if (child.getAttribute('aria-label') !== value)
      child.setAttribute('aria-label', value);
    if (child.title !== value) child.title = value;
  }
}
