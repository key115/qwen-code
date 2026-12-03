/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useEffect, useRef } from 'react';
import { WITTY_LOADING_PHRASES } from '../constants/wittyPhrases.js';
import type { UiLocale } from '@qwen-code/core';
import { useI18nService } from '../i18n/I18nServiceContext.js';
import {
  getLocalizedInformativeTip,
  INFORMATIVE_TIP_CATALOG,
  type InformativeTipId,
} from '../i18n/informativeTips.js';
import { stringWidth } from '../../ink/stringWidth.js';

// 【補足】このファイルの役割: モデルの応答待ち中に表示する「ヒント（tip）」と「気の利いた一言（witty phrase）」を
// 一定間隔でランダムに切り替えるフック。
// - 呼び出し元: packages/harness/cli/src/ui/hooks/useLoadingIndicator.ts（スピナー横の文言表示）。
// - ヒントは i18n 対応のカタログ（../i18n/informativeTips.js）と、呼び出し側から渡される追加ヒントから選ぶ。
// - ヒントは 10 秒、一言は 5 秒ごとに切り替える。ツール実行の確認待ち（isWaiting）中は固定の待機文を表示する。
export const PHRASE_CHANGE_INTERVAL_MS = 10000;
export const WITTY_PHRASE_CHANGE_INTERVAL_MS = 5000;
const NO_ADDITIONAL_TIPS: readonly string[] = Object.freeze([]);

// 【補足】選んだヒントの表し方。組み込みヒントは文字列ではなく id で持ち、表示時に現在の言語へ翻訳する
// （途中で言語を切り替えても同じヒントが正しい言語で出る）。追加ヒントは生の文字列（raw）で持つ。
type TipSelection =
  | { kind: 'builtin'; id: InformativeTipId }
  | { kind: 'raw'; text: string };

// 【補足】ヒントの表示幅（端末上の桁数）を求める。組み込みヒントは英語と中国語の訳のうち広い方を採用し、
// 言語を切り替えても maxLength からはみ出さないようにしている。stringWidth は全角文字を 2 桁と数える。
const getTipSelectionWidth = (selection: TipSelection): number => {
  if (selection.kind === 'raw') return stringWidth(selection.text);
  return Math.max(
    stringWidth(getLocalizedInformativeTip('en', selection.id) ?? ''),
    stringWidth(getLocalizedInformativeTip('zh-CN', selection.id) ?? ''),
  );
};

const fitsMaxLength = (text: string, maxLength?: number): boolean =>
  maxLength === undefined || stringWidth(text) <= maxLength;
/**
 * Custom hook to manage cycling through loading phrases.
 * @param isActive Whether the phrase cycling should be active.
 * @param isWaiting Whether to show a specific waiting phrase.
 * @param showTips Whether to show informative tips.
 * @param showWit Whether to show witty phrases.
 * @param customPhrases Optional list of custom phrases to use instead of built-in witty phrases.
 * @param maxLength Optional maximum length for the selected phrase.
 * @param additionalTips Optional context-specific tips to include in the existing rotation.
 * @returns The current loading phrase.
 */
// 読み込み中の文言を順に切り替えるカスタムフック。
// isActive は切り替えの有効化、isWaiting は専用の待機文、showTips と showWit はヒントと気の利いた文言の表示を指定する。
// customPhrases で組み込み文言を任意の一覧に置き換え、maxLength で長さを制限し、additionalTips で状況に応じたヒントを加えられる。
// 現在の文言を返す。
export const usePhraseCycler = (
  isActive: boolean,
  isWaiting: boolean,
  showTips: boolean = true,
  showWit: boolean = true,
  customPhrases?: string[],
  maxLength?: number,
  additionalTips: readonly string[] = NO_ADDITIONAL_TIPS,
  locale: UiLocale = 'en',
) => {
  const i18n = useI18nService();
  const [currentTipState, setCurrentTipState] = useState<
    TipSelection | undefined
  >(undefined);
  const [currentWittyPhraseState, setCurrentWittyPhraseState] = useState<
    string | undefined
  >(undefined);

  const tipIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const wittyIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const lastTipChangeTimeRef = useRef<number>(0);
  const lastWittyChangeTimeRef = useRef<number>(0);
  const lastSelectedTipRef = useRef<TipSelection | undefined>(undefined);
  const lastSelectedWittyPhraseRef = useRef<string | undefined>(undefined);
  // 【補足】タイマー用 ref と「最後に切り替えた時刻・選んだ値」を ref で保持する。
  // effect が依存値の変化で再実行されても、表示から最低表示時間が経っていなければ同じ文言を使い続け、
  // 文言がちらつかないようにするため。
  const MIN_TIP_DISPLAY_TIME_MS = 10000;
  const MIN_WIT_DISPLAY_TIME_MS = 5000;

  useEffect(() => {
    // Always clear on re-run
    // 再実行時には必ず消去する。
    const clearTimers = () => {
      if (tipIntervalRef.current) {
        clearInterval(tipIntervalRef.current);
        tipIntervalRef.current = null;
      }
      if (wittyIntervalRef.current) {
        clearInterval(wittyIntervalRef.current);
        wittyIntervalRef.current = null;
      }
    };

    clearTimers();

    if (isWaiting) {
      // These are handled by the return value directly for immediate feedback
      // すぐに表示へ反映するため、これらは戻り値で直接扱う。
      return clearTimers;
    }

    if (!isActive || (!showTips && !showWit)) {
      return clearTimers;
    }

    const wittyPhrasesList =
      customPhrases && customPhrases.length > 0
        ? customPhrases
        : WITTY_LOADING_PHRASES;

    const setRandomTip = (force: boolean = false) => {
      if (!showTips) {
        setCurrentTipState(undefined);
        lastSelectedTipRef.current = undefined;
        return;
      }

      // 【補足】force でなく、前回の切り替えから最低表示時間内で、前回のヒントが幅制限にも収まるなら、前回の値を再利用する。
      // 例: 入力欄の幅が変わって maxLength が変化し effect が再実行されても、ヒントが即座に別のものへ変わらない。
      const now = Date.now();
      if (
        !force &&
        now - lastTipChangeTimeRef.current < MIN_TIP_DISPLAY_TIME_MS &&
        lastSelectedTipRef.current &&
        (maxLength === undefined ||
          getTipSelectionWidth(lastSelectedTipRef.current) <= maxLength)
      ) {
        setCurrentTipState(lastSelectedTipRef.current);
        return;
      }

      // 【補足】候補 = 組み込みヒント（現在の言語で表示文字列を作る）＋追加ヒント。`as const` で kind をリテラル型
      // （'builtin' / 'raw'）として固定し、TipSelection のユニオン型に合致させている。
      const availableTips = [
        ...INFORMATIVE_TIP_CATALOG.map(({ id }) => ({
          selection: { kind: 'builtin' as const, id },
          text: getLocalizedInformativeTip(locale, id) ?? '',
        })),
        ...additionalTips.map((text) => ({
          selection: { kind: 'raw' as const, text },
          text,
        })),
      ];
      const filteredTips =
        maxLength !== undefined
          ? availableTips.filter(
              ({ selection }) => getTipSelectionWidth(selection) <= maxLength,
            )
          : availableTips;

      if (filteredTips.length > 0) {
        // 【補足】（下の codeql 抑制コメントの訳）CodeQL の「安全でない乱数」警告は誤検知。秘匿性のない UI の飾り文言（ヒント）の選択に使うだけなので Math.random() で十分。
        // codeql[js/insecure-randomness] false positive: used for non-sensitive UI flavor text (tips)
        const selectedOption =
          filteredTips[Math.floor(Math.random() * filteredTips.length)];
        const selected = selectedOption.selection;
        setCurrentTipState(selected);
        lastSelectedTipRef.current = selected;
        lastTipChangeTimeRef.current = now;
      } else {
        setCurrentTipState(undefined);
        lastSelectedTipRef.current = undefined;
      }
    };

    const setRandomWitty = (force: boolean = false) => {
      if (!showWit) {
        setCurrentWittyPhraseState(undefined);
        lastSelectedWittyPhraseRef.current = undefined;
        return;
      }

      const now = Date.now();
      if (
        !force &&
        now - lastWittyChangeTimeRef.current < MIN_WIT_DISPLAY_TIME_MS &&
        lastSelectedWittyPhraseRef.current &&
        fitsMaxLength(lastSelectedWittyPhraseRef.current, maxLength)
      ) {
        setCurrentWittyPhraseState(lastSelectedWittyPhraseRef.current);
        return;
      }

      const filteredWitty =
        maxLength !== undefined
          ? wittyPhrasesList.filter((phrase) =>
              fitsMaxLength(phrase, maxLength),
            )
          : wittyPhrasesList;

      if (filteredWitty.length > 0) {
        // 【補足】（下の codeql 抑制コメントの訳）同上。気の利いた一言の選択に使うだけなので誤検知。
        // codeql[js/insecure-randomness] false positive: used for non-sensitive UI flavor text (witty phrases)
        const selected =
          filteredWitty[Math.floor(Math.random() * filteredWitty.length)];
        setCurrentWittyPhraseState(selected);
        lastSelectedWittyPhraseRef.current = selected;
        lastWittyChangeTimeRef.current = now;
      } else {
        setCurrentWittyPhraseState(undefined);
        lastSelectedWittyPhraseRef.current = undefined;
      }
    };

    // Select initial random phrases or resume previous ones
    // 初回は文言を無作為に選び、再開時は前回の文言を使う。
    setRandomTip(false);
    setRandomWitty(false);

    // 【補足】初回表示の後は一定間隔で強制的に（force=true）切り替える。タイマーは clearTimers で
    // effect 再実行時とアンマウント時に必ず止める。
    if (showTips) {
      tipIntervalRef.current = setInterval(() => {
        setRandomTip(true);
      }, PHRASE_CHANGE_INTERVAL_MS);
    }

    if (showWit) {
      wittyIntervalRef.current = setInterval(() => {
        setRandomWitty(true);
      }, WITTY_PHRASE_CHANGE_INTERVAL_MS);
    }

    return clearTimers;
  }, [
    isActive,
    isWaiting,
    showTips,
    showWit,
    customPhrases,
    maxLength,
    additionalTips,
    locale,
  ]);

  // 【補足】戻り値の決定。確認待ち中は i18n の固定文言を優先し、一言は表示しない。
  // 組み込みヒントはここで翻訳するので、locale が変わると次の描画で即座に言語が切り替わる。
  let currentTip = undefined;
  let currentWittyPhrase = undefined;

  if (isWaiting) {
    currentTip = i18n.get('status.waitingForConfirmation');
  } else if (isActive) {
    currentTip =
      currentTipState?.kind === 'builtin'
        ? getLocalizedInformativeTip(locale, currentTipState.id)
        : currentTipState?.text;
    currentWittyPhrase = currentWittyPhraseState;
  }

  return { currentTip, currentWittyPhrase };
};
