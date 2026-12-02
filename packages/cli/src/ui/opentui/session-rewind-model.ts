/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure half of the OpenTUI rewind parity (ink RewindSelector): turn
 * filtering, the pick-list scroll window, the restore-option list, and the
 * pick → restore-options/confirm → restoring state machine. Kept free of
 * JSX so the interaction parity is unit-testable without a renderer.
 *
 * 日本語
 * OpenTUI 版の巻き戻し（rewind）機能（ink の RewindSelector と同等）のうち、純粋ロジックの半分。
 * ターンの絞り込み、選択リストのスクロール窓、復元オプションの一覧、そして
 * 「選択（pick）→ 復元オプション/確認（restore-options/confirm）→ 復元中（restoring）」という
 * 状態機械（state machine）を担う。JSX を含めないことで、レンダラー無しでも操作の同等性を
 * 単体テストできるようにしている。
 */

// 【補足】このファイルの役割: /rewind ダイアログのモデル層。UI 部品は session-rewind.tsx
// （OpentuiRewindSelector）で、そこからこのファイルの関数・reducer が import される。
// ダイアログ自体は opentui-dialog-mount.tsx からマウントされる。
// 「巻き戻し」とは、過去のユーザー発言の時点まで会話（と、ファイルチェックポイントが有効ならコード）を戻す機能。

import { t } from '../../i18n/index.js';
import { isSlashCommand } from '../utils/commandUtils.js';
import { isUserTextContent } from '../utils/historyMapping.js';
import { getStartupContextLength } from '@qwen-code/qwen-code-core/core/environmentContext.js';
import type { Content } from '@google/genai';

// 【補足】選択リストで一度に表示するターン数の上限。
export const REWIND_MAX_VISIBLE_ITEMS = 7;

// 【補足】巻き戻し候補となる 1 ターン。promptId はファイル差分の取得キー、
// sentToModel は「実際にモデルへ送られたか」（判明していれば判定に優先して使う）。
export interface RewindTurn {
  id: string;
  text: string;
  promptId?: string;
  sentToModel?: boolean;
}

// 【補足】判定: 空テキストは不可 → sentToModel が明示されていればそれに従う → 無ければ
// スラッシュコマンド（/xxx）や ? で始まるヘルプ入力を除外する（モデルに送られていないため）。
/** Parity of historyMapping.isRealUserTurn for neutral history items. （中立履歴項目向けの historyMapping.isRealUserTurn 相当。巻き戻し先にできる本物のユーザーターンか判定する） */
export function isRewindableTurn(turn: RewindTurn): boolean {
  if (!turn.text) return false;
  if (typeof turn.sentToModel === 'boolean') return turn.sentToModel;
  return !isSlashCommand(turn.text) && !turn.text.startsWith('?');
}

// 【補足】巻き戻し可能なターンだけに絞り込んだ配列を返す。
export function rewindableTurns(turns: readonly RewindTurn[]): RewindTurn[] {
  return turns.filter(isRewindableTurn);
}

/**
 * Locates the API-history cut point for conversation rewind positionally
 * (ink `computeApiTruncationIndex` parity): the index of the
 * `occurrence`-th real user prompt, skipping startup-context and
 * tool-result entries. Never matches on text, so projected-transcript
 * decorations (attachment suffixes, compression) cannot break the match.
 * Returns -1 when the history holds fewer real user prompts than
 * requested (e.g. the turn was absorbed by chat compression).
 *
 * Near-twin of core's `findApiRewindCutPoint`, with a deliberately different
 * degenerate contract: this walk is 1-based and returns -1 for
 * `occurrence <= 0`, where the core walk is 0-based and returns the end of
 * the startup context for `turnIndex <= 0`. The two agree on the first turn
 * only because nothing sits between the startup prelude and the first user
 * prompt today. Any change to the walk semantics — `includeCompressed`, a
 * new structural entry kind to skip, the -1 convention — must be made in
 * both, or OpenTUI rewind computes a different boundary than ACP for the
 * same history.
 *
 * 日本語
 * 会話の巻き戻しにおける API 履歴（モデルへ送る履歴）の切り位置を、位置ベースで求める
 * （ink `computeApiTruncationIndex` と同等）。起動時コンテキストとツール結果のエントリを飛ばしながら、
 * `occurrence` 番目の本物のユーザープロンプトのインデックスを返す。テキストでは一致判定しないので、
 * 表示用トランスクリプトの装飾（添付ファイルの接尾辞、圧縮など）が一致判定を壊すことはない。
 * 履歴中の本物のユーザープロンプトが要求数より少ない場合（例: そのターンがチャット圧縮に吸収された）は -1 を返す。
 *
 * core の `findApiRewindCutPoint` とほぼ双子の関数だが、退化ケースの約束事を意図的に変えてある。
 * こちらは 1 始まりで `occurrence <= 0` なら -1 を返すが、core 側は 0 始まりで `turnIndex <= 0` なら
 * 起動時コンテキストの終端を返す。両者が最初のターンで一致するのは、現在は起動時の前置きと
 * 最初のユーザープロンプトの間に何も無いからにすぎない。走査の意味（`includeCompressed`、
 * 新たに飛ばす構造的エントリの種類、-1 の約束）を変えるときは両方を変更すること。さもないと、
 * 同じ履歴に対して OpenTUI の巻き戻しが ACP とは異なる境界を計算してしまう。
 *
 * 【注意: 実装との差異】【推測】現在の ink の computeApiTruncationIndex（ui/utils/historyMapping.ts）は
 * promptId/rewindId による同一性で解決しており、この関数のような純粋な位置ベースではない
 * （core の api-user-prompt.ts のコメントも「Live Ink resolves identities」と記述）。
 * また、この関数は現在 session-rewind.test.ts からのみ参照されている。
 */
export function rewindApiCutPoint(
  apiHistory: Content[],
  occurrence: number,
): number {
  const startIndex = getStartupContextLength(apiHistory, {
    includeCompressed: true,
  });
  let seen = 0;
  for (let idx = startIndex; idx < apiHistory.length; idx++) {
    if (!isUserTextContent(apiHistory[idx]!)) continue;
    seen += 1;
    if (seen === occurrence) return idx;
  }
  return -1;
}

// 【補足】スクロール窓の計算結果。offset=表示開始位置、visibleCount=表示件数、
// showScrollUp/Down=上下にまだ項目があることを示す矢印（↑/↓）を出すか。
export interface RewindScrollWindow {
  offset: number;
  visibleCount: number;
  showScrollUp: boolean;
  showScrollDown: boolean;
}

// 【補足】選択中の項目がなるべく窓の中央に来るよう offset を決め、0〜(total - visibleCount) に収める。
// 例: total=10, 表示 7, selectedIndex=9 → offset = 9-3=6 → 上限 3 に丸められ、項目 3〜9 を表示。
/** Parity of the RewindSelector pick-list scroll offset computation. （RewindSelector の選択リストのスクロール位置計算と同等） */
export function rewindScrollWindow(
  total: number,
  maxVisibleCap: number,
  selectedIndex: number,
): RewindScrollWindow {
  const visibleCount = Math.min(Math.max(0, maxVisibleCap), Math.max(0, total));
  if (total <= visibleCount) {
    return {
      offset: 0,
      visibleCount,
      showScrollUp: false,
      showScrollDown: false,
    };
  }
  const halfVisible = Math.floor(visibleCount / 2);
  let offset = selectedIndex - halfVisible;
  offset = Math.max(0, offset);
  offset = Math.min(total - visibleCount, offset);
  return {
    offset,
    visibleCount,
    showScrollUp: offset > 0,
    showScrollDown: offset + visibleCount < total,
  };
}

/** Structural parity of core DiffStats (the fields RewindSelector reads). （core の DiffStats と構造的に同じ型。RewindSelector が読むフィールドだけを定義） */
export interface RewindDiffStats {
  filesChanged: string[];
  insertions: number;
  deletions: number;
}

// 【補足】復元オプション 1 件。key: both=コードと会話、conversation=会話のみ、code=コードのみ、cancel=やめる。
export interface RestoreOptionItem {
  key: 'both' | 'conversation' | 'code' | 'cancel';
  label: string;
  detail?: string;
}

// 【補足】ファイル変更（diffStats）がある場合だけ「コードと会話」「コードのみ」を出す。
// `diffStats!` の `!` は、hasChanges が true なら diffStats は必ず存在すると TypeScript に伝える非 null アサーション。
/** Parity of RewindSelector.getRestoreOptions. （RewindSelector.getRestoreOptions と同等） */
export function buildRestoreOptions(
  diffStats: RewindDiffStats | undefined,
): RestoreOptionItem[] {
  const hasChanges = !!diffStats && diffStats.filesChanged.length > 0;
  const options: RestoreOptionItem[] = [];

  if (hasChanges) {
    const fileCount = diffStats!.filesChanged.length;
    const detail = t(
      fileCount === 1
        ? '(+{{insertions}} -{{deletions}} in {{count}} file)'
        : '(+{{insertions}} -{{deletions}} in {{count}} files)',
      {
        insertions: String(diffStats!.insertions),
        deletions: String(diffStats!.deletions),
        count: String(fileCount),
      },
    );
    options.push({
      key: 'both',
      label: t('Restore code and conversation'),
      detail,
    });
  }

  options.push({
    key: 'conversation',
    label: t('Restore conversation only'),
  });

  if (hasChanges) {
    options.push({
      key: 'code',
      label: t('Restore code only'),
    });
  }

  options.push({
    key: 'cancel',
    label: t('Never mind'),
  });

  return options;
}

// 【補足】ダイアログの段階。pick=ターン選択、restore-options=復元方法の選択（ファイルチェックポイント有効時）、
// confirm=従来の Y/N 確認（無効時）、restoring=復元処理中。
export type RewindPhase = 'pick' | 'restore-options' | 'confirm' | 'restoring';

// 【補足】reducer が管理する状態。selectedIndex=リスト上のカーソル位置、selectedTurnIndex=決定したターン
// （pick 段階では null）、restoreOptionIndex=復元オプションのカーソル位置。
export interface RewindState {
  phase: RewindPhase;
  turnCount: number;
  selectedIndex: number;
  selectedTurnIndex: number | null;
  restoreOptionIndex: number;
}

// 【補足】reducer に渡すアクション（Redux 風）。type で判別する判別共用体で、
// 種類ごとに必要な追加データ（例: enter-pick の fileCheckpointingEnabled）を持つ。
export type RewindAction =
  | { type: 'select-up' }
  | { type: 'select-down' }
  | { type: 'enter-pick'; fileCheckpointingEnabled: boolean }
  | { type: 'option-up'; optionCount: number }
  | { type: 'option-down'; optionCount: number }
  | { type: 'back' }
  | { type: 'begin-restore' }
  | { type: 'restore-error' };

/** Ink starts the pick list on the most recent turn. （ink と同様、選択リストは最新のターンを選んだ状態で始まる） */
export function createRewindState(turnCount: number): RewindState {
  return {
    phase: 'pick',
    turnCount,
    selectedIndex: Math.max(0, Math.floor(turnCount) - 1),
    selectedTurnIndex: null,
    restoreOptionIndex: 0,
  };
}

/**
 * One clamped step of the restore-option cursor. Shared by the reducer and by
 * the key handler, which has to know where a burst of arrows landed before
 * React has re-rendered the reducer's answer.
 *
 * 日本語
 * 復元オプションのカーソルを範囲内に収めつつ 1 段動かす。reducer とキーハンドラーの両方で共有する。
 * キーハンドラーは、矢印キーが連打されたとき、React が reducer の結果で再描画する前に
 * カーソルがどこへ行き着いたかを知る必要があるためである。
 */
export function stepRestoreOption(
  current: number,
  delta: -1 | 1,
  optionCount: number,
): number {
  return Math.min(Math.max(0, optionCount - 1), Math.max(0, current + delta));
}

// 【補足】状態遷移関数（React の useReducer に渡す）。現在の状態とアクションから新しい状態を返す純粋関数で、
// 状態オブジェクトは書き換えずスプレッド構文 `{ ...state, ... }` で新しいオブジェクトを作る（イミュータブル更新）。
// 遷移の概要:
//   pick --enter-pick--> restore-options（チェックポイント有効）/ confirm（無効）
//   restore-options/confirm --back--> pick、--begin-restore--> restoring
//   restoring --restore-error--> pick（復元失敗時は選び直し）
// 現在の段階で意味を持たないアクションは無視して同じ state を返す。
export function rewindReducer(
  state: RewindState,
  action: RewindAction,
): RewindState {
  switch (action.type) {
    case 'select-up': {
      if (state.phase !== 'pick') return state;
      return { ...state, selectedIndex: Math.max(0, state.selectedIndex - 1) };
    }
    case 'select-down': {
      if (state.phase !== 'pick') return state;
      return {
        ...state,
        selectedIndex: Math.min(state.turnCount - 1, state.selectedIndex + 1),
      };
    }
    case 'enter-pick': {
      if (state.phase !== 'pick' || state.turnCount === 0) return state;
      return {
        ...state,
        phase: action.fileCheckpointingEnabled ? 'restore-options' : 'confirm',
        selectedTurnIndex: state.selectedIndex,
        restoreOptionIndex: 0,
      };
    }
    case 'option-up': {
      if (state.phase !== 'restore-options') return state;
      return {
        ...state,
        restoreOptionIndex: stepRestoreOption(
          state.restoreOptionIndex,
          -1,
          action.optionCount,
        ),
      };
    }
    case 'option-down': {
      if (state.phase !== 'restore-options') return state;
      return {
        ...state,
        restoreOptionIndex: stepRestoreOption(
          state.restoreOptionIndex,
          1,
          action.optionCount,
        ),
      };
    }
    case 'back': {
      if (state.phase === 'pick' || state.phase === 'restoring') return state;
      return {
        ...state,
        phase: 'pick',
        selectedTurnIndex: null,
        restoreOptionIndex: 0,
      };
    }
    case 'begin-restore': {
      if (state.phase === 'pick' || state.phase === 'restoring') return state;
      return { ...state, phase: 'restoring' };
    }
    case 'restore-error': {
      if (state.phase !== 'restoring') return state;
      return {
        ...state,
        phase: 'pick',
        selectedTurnIndex: null,
        restoreOptionIndex: 0,
      };
    }
    default:
      return state;
  }
}
