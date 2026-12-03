/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { checkExhaustive } from '@qwen-code/core';
import type { TextBuffer } from '../components/shared/text-buffer.js';

// 【補足】このファイルの役割: モデル（LLM）が応答の最後に提案した「次にやること」候補
// （next action suggestion）を、入力欄が空のときに表示し、キー操作で入力欄へ採用・Esc で取り消しできるようにするフック。
// - 呼び出し元: packages/harness/cli/src/ui/components/InputPrompt.tsx。
//   候補データは packages/harness/cli/src/ui/AppContainer.tsx が state（modelNextActionSuggestions）として保持し、
//   UIStateContext 経由で InputPrompt に渡される。
// - 主な仕組み:
//   1. getModelNextActionSuggestions() で候補文字列を整形（番号・箇条書き記号を除去、重複除去、最大 1 件）。
//   2. classifyNextActionSuggestion() で「セキュリティスキャン系か」を正規表現で分類する。
//   3. 採用（accept）→ 取り消し（revert）→ 送信（submission）の流れを、AcceptState という
//      状態機械（state machine）で管理する。状態は useRef に持ち、再レンダーを起こさない。
// 【補足】TypeScript の文字列リテラル型のユニオン（'L2' | 'L3' | ...）は Java の enum に近いが、
// 実行時は単なる文字列で、コンパイラが取りうる値を検査する。
export type NextActionKind = 'model';

export interface NextActionSuggestion {
  kind: NextActionKind;
  label: string;
  text: string;
  category: 'security_scan' | 'other';
  securityMode?: 'L2' | 'L3' | 'project_file' | 'unknown';
}

export interface NextActionSuggestionSet {
  signature: string;
  items: NextActionSuggestion[];
}

export interface ModelNextActionSuggestionSet {
  id: number;
  promptId: string;
  items: readonly string[];
}

export interface UseNextActionSuggestionsOptions {
  buffer: TextBuffer;
  modelSuggestions?: ModelNextActionSuggestionSet | null;
  active: boolean;
}

export interface UseNextActionSuggestionsReturn {
  suggestions: NextActionSuggestion[];
  isVisible: boolean;
  accept: (index: number) => boolean;
  /**
   * Undo the most recent accept: if the buffer still holds exactly the
   * accepted suggestion text, clear it so the suggestions become visible
   * again. Returns true when a revert happened.
   */
  // 直前の候補の採用を取り消す。
  // バッファーの内容が採用した候補と完全に一致したままなら消去し、候補を再表示する。
  // 実際に取り消したときは true。
  revertAccept: () => boolean;
  /**
   * Mark that the current buffer is being submitted. Only a submission that
   * begins from the armed state (buffer exactly holds the accepted text)
   * may later be re-armed by resolveFailedSubmission; submissions of
   * user-edited text stay non-revertable.
   */
  // 現在のバッファーを送信中として記録する。
  // 採用したテキストがそのまま残る armed 状態から始まった送信だけが、失敗後に resolveFailedSubmission によって再び取り消し可能になる。
  // ユーザーが編集したテキストの送信は対象外。
  beginSubmission: () => void;
  /**
   * Resolve a failed submit. Pass the restored text when the buffer was
   * restored to its pre-submit content, or null when the user's own draft
   * was kept instead. Re-arms the ESC revert only for a restored
   * submission that began from armed and whose text is the accepted
   * suggestion; a kept draft is never re-armed, even when it happens to
   * match the accepted text.
   */
  // 送信失敗時の状態を確定する。
  // 送信前のテキストを復元した場合はその値を、ユーザー自身の下書きを保持した場合は null を渡す。
  // armed から開始し、復元後も採用した候補どおりの場合だけ Esc による取り消しを再び有効にする。
  // 保持した下書きが候補と偶然同じでも有効にしない。
  resolveFailedSubmission: (restoredText: string | null) => void;
  clear: () => void;
  recordSubmission: (submittedText: string) => void;
}

// 【補足】表示する候補の最大数。モデルが複数提案しても先頭 1 件だけを使う。
const MAX_SUGGESTIONS = 1;

interface TrackedSuggestionSet {
  signature: string;
  items: NextActionSuggestion[];
}

/**
 * Accept/revert lifecycle as a single discriminated state so no forked
 * combination (e.g. armed without an accept record) is representable:
 * - idle:       no accepted suggestion.
 * - armed:      the buffer still holds the accepted text; ESC reverts
 *               (while vim is in INSERT mode the prompt defers the revert
 *               to the next ESC, which arrives from NORMAL mode).
 * - submitting: the accepted text is being submitted — the programmatic
 *               buffer clear before onSubmit must not count as a user
 *               edit. A failed submit resolves back to armed, success to
 *               idle.
 * - pending:    the buffer deviated through a user edit, or a failed
 *               submit restored non-accepted text / kept the user's own
 *               draft. Never re-armable.
 */
// 採用から取り消しまでを一つの判別可能な状態で表し、採用記録がないのに armed といった矛盾を防ぐ。
// idle は未採用。
// armed はバッファーが採用時の内容のままで Esc により戻せる状態。
// Vim の挿入モードでは通常モードに移った後の次の Esc に取り消しを委ねる。
// submitting は送信中で、onSubmit 前のプログラムによる消去をユーザー編集とみなさない。
// 失敗なら armed、成功なら idle に移る。
// pending はユーザー編集でテキストが変わった場合や、失敗後に別の内容を復元したり下書きを保持した場合で、再び取り消せる状態にはしない。
// 【補足】AcceptState は「判別可能なユニオン型（discriminated union）」。phase フィールドの値で
// どの形かを TypeScript が判別し、idle のときは tracked/index が存在しないことを型で保証する。
// Java の sealed interface + record に近い発想。
type AcceptState =
  | { phase: 'idle' }
  | {
      phase: 'armed' | 'submitting' | 'pending';
      tracked: TrackedSuggestionSet;
      index: number;
    };

const IDLE_ACCEPT_STATE: AcceptState = { phase: 'idle' };

// 【補足】採用中の候補（tracked.items[index]）を取り出す。idle なら undefined。
function getAcceptedItem(state: AcceptState): NextActionSuggestion | undefined {
  return state.phase === 'idle'
    ? undefined
    : state.tracked.items[state.index];
}

// 【補足】状態機械への入力イベント一覧。type の値で種類を区別する（これも判別可能なユニオン）。
type AcceptEvent =
  | { type: 'accepted'; tracked: TrackedSuggestionSet; index: number }
  | { type: 'buffer_changed'; text: string }
  | { type: 'reverted' }
  | { type: 'accept_abandoned' }
  | { type: 'submission_started'; text: string }
  | { type: 'submission_failed'; restoredText: string | null }
  | { type: 'submission_recorded' };

// Single transition function for the accept/revert lifecycle (per the CLI
// AGENTS.md rule to use reducers for complex state transitions). Every
// state change is routed through here so no phase branch can be missed by
// a stray mutation.
// 採用と取り消しの状態遷移を一つの関数に集約する。
// 複雑な状態遷移にはリデューサーを使うという CLI の AGENTS.md の規則に沿い、局所的な変更で状態の分岐が抜けないよう、すべての変更をここに通す。
function acceptStateReducer(
  state: AcceptState,
  event: AcceptEvent,
): AcceptState {
  switch (event.type) {
    case 'accepted':
      return { phase: 'armed', tracked: event.tracked, index: event.index };
    case 'buffer_changed': {
      // A user edit that deviates from the accepted text disarms revert;
      // submitting is exempt because its buffer clear is programmatic.
      // ユーザーの編集で採用した内容と一致しなくなれば取り消しを無効にする。
      // 送信中の消去はプログラムによるものなので例外とする。
      if (state.phase !== 'armed') return state;
      const acceptedItem = getAcceptedItem(state);
      return acceptedItem && event.text === acceptedItem.text
        ? state
        : { ...state, phase: 'pending' };
    }
    case 'reverted':
      return IDLE_ACCEPT_STATE;
    case 'accept_abandoned':
      // The accept record ends without a submission (set replaced,
      // dismissed, another accept, or session end).
      // 候補の集合の置き換え、表示の取り消し、別の候補の採用、セッション終了などにより、送信せずに採用記録を閉じる。
      return IDLE_ACCEPT_STATE;
    case 'submission_started': {
      // Only a submission of the exact accepted text may later re-arm.
      // 採用した内容をそのまま送信した場合だけ、後で取り消しを再び有効にできる。
      if (state.phase !== 'armed') return state;
      const acceptedItem = getAcceptedItem(state);
      return acceptedItem && event.text === acceptedItem.text
        ? { ...state, phase: 'submitting' }
        : state;
    }
    case 'submission_failed': {
      if (state.phase !== 'submitting') return state;
      // A null restoredText means the buffer kept the user's own draft
      // rather than being restored, so this accept can never re-arm —
      // otherwise ESC would clear text the user typed themselves.
      // restoredText が null なら復元せずにユーザー自身の下書きを保持したので、この採用の取り消しは二度と有効にしない。
      // 有効にすると Esc でユーザーが入力したテキストまで消えてしまう。
      if (event.restoredText === null) return { ...state, phase: 'pending' };
      const acceptedItem = getAcceptedItem(state);
      return acceptedItem && event.restoredText === acceptedItem.text
        ? { ...state, phase: 'armed' }
        : { ...state, phase: 'pending' };
    }
    case 'submission_recorded':
      return IDLE_ACCEPT_STATE;
    // 【補足】checkExhaustive(event) は「すべての case を処理したか」をコンパイル時に検査する仕掛け。
    // 新しいイベント種別を追加して case を書き忘れると、ここで event が never 型にならず型エラーになる。
    default:
      return checkExhaustive(event);
  }
}

// 【補足】候補の先頭にある「1.」「2)」「-」「•」などの番号・箇条書き記号を取り除くための正規表現。
// 以下の SECURITY_* はセキュリティスキャン系の候補を英語・中国語のキーワードで判定する正規表現:
//   - L2: 軽量（lightweight）レビュー／スキャン
//   - L3: 深い（deep）レビュー／スキャン
//   - project_file: L4 やリポジトリ全体・ファイル単位のスキャン
//   - SECURITY_CATEGORY_RE: 上記に当てはまらないが security / vulnerab（脆弱性）などを含むもの
// 判定結果はテレメトリや UI 上の扱い分けに使われる【推測】。
const MODEL_SUGGESTION_PREFIX_RE = /^\s*(?:\d+[.)]|[-\u2022])\s*/u;

const SECURITY_L2_RE =
  /(?:\bL2\b.{0,24}(?:review|scan|security|审查|扫描|安全)|(?:review|scan|security|审查|扫描|安全).{0,24}\bL2\b|lightweight\s+(?:review|scan)|轻量(?:级)?(?:审查|扫描|检查))/iu;
const SECURITY_L3_RE =
  /(?:\bL3\b.{0,24}(?:review|scan|security|审查|扫描|安全)|(?:review|scan|security|审查|扫描|安全).{0,24}\bL3\b|deep\s+(?:review|scan)|深度(?:审查|扫描|检查))/iu;
const SECURITY_PROJECT_FILE_RE =
  /(?:\bL4\b.{0,24}(?:scan|security|扫描|安全)|(?:scan|security|扫描|安全).{0,24}\bL4\b|project\s*\/\s*file\s+scan|(?:scan|security).{0,24}(?:whole|entire)\s+(?:repository|repo)|(?:whole|entire)\s+(?:repository|repo).{0,24}(?:scan|security)|(?:扫描|检查|安全).{0,8}(?:全|整个)(?:项目|仓库|代码库)|全(?:项目|仓库|代码库).{0,8}(?:扫描|检查|安全)|整个(?:项目|仓库|代码库).{0,8}(?:扫描|检查|安全)|(?:项目|仓库|代码库|文件|路径).{0,8}(?:扫描|检查))/iu;
const SECURITY_CATEGORY_RE =
  /(?:security|vulnerab|安全|漏洞)/iu;

// 【補足】候補テキストを分類する。上から順に評価し、最初に一致したものを返す（L2 → L3 → project_file → unknown）。
// 戻り値型 Pick<T, K> は「型 T から K のプロパティだけを抜き出した型」を表すユーティリティ型。
export function classifyNextActionSuggestion(text: string): Pick<
  NextActionSuggestion,
  'category' | 'securityMode'
> {
  if (SECURITY_L2_RE.test(text)) {
    return { category: 'security_scan', securityMode: 'L2' };
  }
  if (SECURITY_L3_RE.test(text)) {
    return { category: 'security_scan', securityMode: 'L3' };
  }
  if (SECURITY_PROJECT_FILE_RE.test(text)) {
    return { category: 'security_scan', securityMode: 'project_file' };
  }
  if (SECURITY_CATEGORY_RE.test(text)) {
    return { category: 'security_scan', securityMode: 'unknown' };
  }
  return { category: 'other' };
}

// 【補足】モデルの生の提案（ModelNextActionSuggestionSet）を表示用の候補セットに変換する。
// 処理手順: 1) 先頭の番号・記号を除去して trim、2) 空文字と重複を除外、3) 最大件数で切る、4) 分類を付ける。
// signature（`model:<id>`）は候補セットの識別子で、「同じ候補セットを Esc で閉じたか」などの判定に使う。
// 有効な候補が 1 件も無ければ null（＝表示しない）。
export function getModelNextActionSuggestions(
  modelSuggestions: ModelNextActionSuggestionSet | null | undefined,
): NextActionSuggestionSet | null {
  if (!modelSuggestions) {
    return null;
  }

  const seen = new Set<string>();
  const items = modelSuggestions.items
    .map((item) => item.replace(MODEL_SUGGESTION_PREFIX_RE, '').trim())
    .filter((item) => {
      if (!item || seen.has(item)) {
        return false;
      }
      seen.add(item);
      return true;
    })
    .slice(0, MAX_SUGGESTIONS)
    .map((item): NextActionSuggestion => {
      const classification = classifyNextActionSuggestion(item);
      return {
        kind: 'model',
        label: item,
        text: item,
        ...classification,
      };
    });

  if (items.length === 0) {
    return null;
  }

  return {
    signature: `model:${modelSuggestions.id}`,
    items,
  };
}

// 【補足】フック本体。主な state / ref の役割:
//   - suppressedSignature: ユーザーが閉じた（clear）候補セットの signature。同じセットは再表示しない。
//   - trackedSetRef: 現在追跡中の候補セット。セットが入れ替わったら古い採用記録を放棄する。
//   - acceptStateRef: 採用状態機械の現在値。キー操作のたびに同期的に読むため state ではなく ref に置く
//     （state だと再レンダーまで値が更新されず、連続したキー入力で古い値を読んでしまう）。
export function useNextActionSuggestions({
  buffer,
  modelSuggestions,
  active,
}: UseNextActionSuggestionsOptions): UseNextActionSuggestionsReturn {
  const [suppressedSignature, setSuppressedSignature] = useState<string | null>(
    null,
  );

  const modelSuggestionSet = useMemo(
    () => getModelNextActionSuggestions(modelSuggestions),
    [modelSuggestions],
  );

  // 【補足】候補を表示する条件: フックが有効、入力欄が空、候補があり、かつユーザーが閉じたセットではない。
  const isVisible =
    active &&
    buffer.text.length === 0 &&
    modelSuggestionSet !== null &&
    modelSuggestionSet.signature !== suppressedSignature;

  const trackedSetRef = useRef<TrackedSuggestionSet | null>(null);
  const acceptStateRef = useRef<AcceptState>(IDLE_ACCEPT_STATE);
  const dispatchAcceptEvent = useCallback((event: AcceptEvent) => {
    acceptStateRef.current = acceptStateReducer(acceptStateRef.current, event);
  }, []);

  // Route buffer changes through the reducer (armed → pending on user
  // edits that deviate from the accepted text).
  // バッファー変更はリデューサーに通す。
  // ユーザーの編集で採用時の内容から変われば armed から pending に移る。
  useEffect(() => {
    dispatchAcceptEvent({ type: 'buffer_changed', text: buffer.text });
  }, [buffer.text, dispatchAcceptEvent]);

  // Close a still-open accept record without a submission (set replaced,
  // dismissed, another accept, or session end).
  // 候補の集合の置き換え、表示の取り消し、別の候補の採用、セッションの終了などで、送信しないまま残った採用記録を閉じる。
  const abandonAcceptedSuggestion = useCallback(() => {
    if (acceptStateRef.current.phase === 'idle') return;
    dispatchAcceptEvent({ type: 'accept_abandoned' });
  }, [dispatchAcceptEvent]);

  // 【補足】候補セットが変わったときの処理:
  //   1. 追跡中のセットと signature が異なれば、古い採用記録を放棄して追跡を解除する。
  //   2. 表示中の新しいセットがあり、まだ追跡していなければ追跡を開始する。
  useEffect(() => {
    const nextSignature = modelSuggestionSet?.signature;
    const tracked = trackedSetRef.current;
    if (tracked && nextSignature !== tracked.signature) {
      abandonAcceptedSuggestion();
      trackedSetRef.current = null;
    }

    if (!isVisible || !modelSuggestionSet) return;
    if (trackedSetRef.current?.signature === modelSuggestionSet.signature) {
      return;
    }

    trackedSetRef.current = {
      signature: modelSuggestionSet.signature,
      items: modelSuggestionSet.items,
    };
  }, [
    isVisible,
    modelSuggestionSet,
    abandonAcceptedSuggestion,
  ]);

  // An accept still open when the hook unmounts is discarded.
  // フックのアンマウント時に残っている採用記録は捨てる。
  useEffect(
    () => () => {
      abandonAcceptedSuggestion();
    },
    [abandonAcceptedSuggestion],
  );

  const clear = useCallback(() => {
    if (modelSuggestionSet) {
      // clear() 的调用点都由 isVisible（空 buffer）守卫，与持有已接受文本的
      // 'armed' 互斥，所以此处只需收尾仍开启的 accept 记录。
      // 【補足】（上の中国語コメントの訳）clear() の呼び出し箇所はすべて isVisible（バッファーが空）で守られており、
      // 採用したテキストを保持している 'armed' 状態とは同時に起こらない。そのためここでは、まだ開いている採用記録を閉じるだけでよい。
      // その後 suppressedSignature に記録して、この候補セットを再表示しないようにする。
      abandonAcceptedSuggestion();
      setSuppressedSignature(modelSuggestionSet.signature);
    }
  }, [modelSuggestionSet, abandonAcceptedSuggestion]);

  const accept = useCallback(
    (index: number): boolean => {
      if (!modelSuggestionSet || !isVisible) {
        return false;
      }
      const suggestion = modelSuggestionSet.items[index];
      if (!suggestion) {
        return false;
      }
      let tracked = trackedSetRef.current;
      if (!tracked) {
        tracked = {
          signature: modelSuggestionSet.signature,
          items: modelSuggestionSet.items,
        };
        trackedSetRef.current = tracked;
      }
      // An earlier accept still open (e.g. edited into pending, then the
      // buffer emptied) ends as abandoned before the new accept opens.
      // 前の採用記録が閉じていなければ、新しい採用を記録する前に放棄済みとする。
      // たとえば編集で pending になった後、バッファーが空になった場合。
      abandonAcceptedSuggestion();
      dispatchAcceptEvent({ type: 'accepted', tracked, index });
      // No suppression on accept: visibility is gated by the non-empty
      // buffer, so deleting the inserted text brings the suggestions back.
      // 候補の採用自体では表示を抑制しない。
      // バッファーが空でないときだけ候補を隠すので、挿入した文字列を消すと候補が戻る。
      buffer.setText(suggestion.text);
      return true;
    },
    [
      buffer,
      dispatchAcceptEvent,
      isVisible,
      modelSuggestionSet,
      abandonAcceptedSuggestion,
    ],
  );

  // 【補足】Esc による取り消し。armed 状態で、かつ入力欄がまだ採用した文字列そのままのときだけ入力欄を空にする。
  // 空になれば isVisible が true に戻り、候補が再び表示される。
  const revertAccept = useCallback((): boolean => {
    const state = acceptStateRef.current;
    if (state.phase !== 'armed') {
      return false;
    }
    const acceptedItem = getAcceptedItem(state);
    if (!acceptedItem || buffer.text !== acceptedItem.text) {
      return false;
    }
    dispatchAcceptEvent({ type: 'reverted' });
    buffer.setText('');
    return true;
  }, [buffer, dispatchAcceptEvent]);

  // 【補足】以下 3 つは InputPrompt の送信処理から呼ばれ、状態機械に送信の開始・失敗・完了を伝える。
  //   - beginSubmission: Enter 押下直後（バッファーが消される前）に呼ぶ。
  //   - resolveFailedSubmission: 送信が失敗して入力欄が復元されたときに呼ぶ。
  //   - recordSubmission: 送信が成功したときに呼び、採用記録を終える（引数は現状使わない）。
  const beginSubmission = useCallback(() => {
    dispatchAcceptEvent({ type: 'submission_started', text: buffer.text });
  }, [buffer, dispatchAcceptEvent]);

  const resolveFailedSubmission = useCallback(
    (restoredText: string | null) => {
      dispatchAcceptEvent({ type: 'submission_failed', restoredText });
    },
    [dispatchAcceptEvent],
  );

  const recordSubmission = useCallback(
    (_submittedText: string) => {
      dispatchAcceptEvent({ type: 'submission_recorded' });
    },
    [dispatchAcceptEvent],
  );

  return {
    suggestions: isVisible ? modelSuggestionSet.items : [],
    isVisible,
    accept,
    revertAccept,
    beginSubmission,
    resolveFailedSubmission,
    clear,
    recordSubmission,
  };
}
