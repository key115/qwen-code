/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { checkExhaustive } from '../../utils/checks.js';

// 【補足】このファイルの役割: 拡張機能（extension）の更新確認・更新処理の状態を管理する
// React の reducer（useReducer 用の純粋関数）と、その状態・アクションの型を定義する。
// 主な利用元は ui/hooks/useExtensionUpdates.ts（useReducer(extensionUpdatesReducer, ...) で状態を保持し、
// 起動時の一括更新チェックや通知の要否判定に使う）。表示側は
// components/extensions/** や components/views/ExtensionsList.tsx が ExtensionUpdateState を参照する。

// 【補足】拡張機能 1 件ごとの更新状態。文字列 enum なので、値はそのまま UI 表示用の文言にもなる
// （Java の enum と違い、TypeScript の文字列 enum は実行時に値がただの文字列）。
export enum ExtensionUpdateState {
  CHECKING_FOR_UPDATES = 'checking for updates',
  UPDATED_NEEDS_RESTART = 'updated, needs restart',
  UPDATED_WITH_WARNINGS = 'updated with warnings',
  UPDATING = 'updating',
  UPDATED = 'updated',
  UPDATE_AVAILABLE = 'update available',
  UP_TO_DATE = 'up to date',
  ERROR = 'error',
  NOT_UPDATABLE = 'not updatable',
  UNKNOWN = 'unknown',
}

// 【補足】拡張機能 1 件の状態。processed は「この状態について通知などの後処理を済ませたか」の
// フラグで、状態が変わるたびに false へ戻される（SET_STATE 参照）。同じ通知の重複表示を防ぐ。
export interface ExtensionUpdateStatus {
  status: ExtensionUpdateState;
  processed: boolean;
}

// 【補足】reducer が保持する全体状態。
// - extensionStatuses: 拡張機能名 → 状態 の Map
// - batchChecksInProgress: 実行中の一括更新チェックの数。0 より大きい間は「確認中」とみなされ、
//   useExtensionUpdates.ts 側で通知処理を保留する。
export interface ExtensionUpdatesState {
  extensionStatuses: Map<string, ExtensionUpdateStatus>;
  batchChecksInProgress: number;
}

export const initialExtensionUpdatesState: ExtensionUpdatesState = {
  extensionStatuses: new Map(),
  batchChecksInProgress: 0,
};

// 【補足】reducer に渡すアクションのユニオン型（判別可能ユニオン / discriminated union）。
// `type` フィールドの値で TypeScript が型を絞り込むため、各 case 内では payload の形が確定する。
// Java でいえば sealed interface + record の組み合わせに近い。
export type ExtensionUpdateAction =
  | {
      type: 'SET_STATE';
      payload: { name: string; state: ExtensionUpdateState };
    }
  | {
      type: 'SET_PROCESSED';
      payload: { name: string; processed: boolean };
    }
  | { type: 'BATCH_CHECK_START' }
  | { type: 'BATCH_CHECK_END' };

// 【補足】状態遷移を行う reducer。React の規約どおり元の state は変更せず（イミュータブル）、
// 変化がある場合のみ新しいオブジェクト・新しい Map を作って返す。値が変わらないときは同じ state を
// そのまま返すことで、React の再レンダリングを省ける（参照が同一なら更新なしと判定される）。
export function extensionUpdatesReducer(
  state: ExtensionUpdatesState,
  action: ExtensionUpdateAction,
): ExtensionUpdatesState {
  switch (action.type) {
    case 'SET_STATE': {
      const existing = state.extensionStatuses.get(action.payload.name);
      if (existing?.status === action.payload.state) {
        return state;
      }
      const newStatuses = new Map(state.extensionStatuses);
      newStatuses.set(action.payload.name, {
        status: action.payload.state,
        processed: false,
      });
      return { ...state, extensionStatuses: newStatuses };
    }
    case 'SET_PROCESSED': {
      const existing = state.extensionStatuses.get(action.payload.name);
      if (!existing || existing.processed === action.payload.processed) {
        return state;
      }
      const newStatuses = new Map(state.extensionStatuses);
      newStatuses.set(action.payload.name, {
        ...existing,
        processed: action.payload.processed,
      });
      return { ...state, extensionStatuses: newStatuses };
    }
    case 'BATCH_CHECK_START':
      return {
        ...state,
        batchChecksInProgress: state.batchChecksInProgress + 1,
      };
    case 'BATCH_CHECK_END':
      return {
        ...state,
        batchChecksInProgress: state.batchChecksInProgress - 1,
      };
    default:
      // 【補足】すべての case を網羅していれば action はここで never 型になる。
      // 新しいアクション型を追加して case を書き忘れると、コンパイルエラーで検出できる。
      checkExhaustive(action);
  }
}
