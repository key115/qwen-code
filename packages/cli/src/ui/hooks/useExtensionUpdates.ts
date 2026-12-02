/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能（extension）まわりの UI 状態を扱う複数のフックをまとめたファイル。
//   - useConfirmUpdateRequests: 拡張機能の更新／インストール時の「確認ダイアログ」要求のキュー管理
//   - useSettingInputRequests: 拡張機能の設定値（API キー等）入力ダイアログ要求のキュー管理
//   - usePluginChoiceRequests: マーケットプレイスからプラグインを選ぶダイアログ要求のキュー管理
//   - useExtensionUpdates: 起動時に全拡張機能の更新有無を確認し、自動更新または通知を行う
// いずれも主な呼び出し元は ui/AppContainer.tsx。更新処理の本体はコアの extension/extensionManager.ts。
// 要求キューは「元の要求（コア側のコールバック）」を包んだラッパーをリストに積み、
// ユーザーが応答したら同一性（参照の一致）でリストから取り除いてから元のコールバックを呼ぶ、という共通パターン。
import type { ExtensionManager } from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import { getExtensionDisplayName } from '@qwen-code/qwen-code-core/extension/i18n.js';
import { getCurrentLanguage } from '../../i18n/index.js';
import { getErrorMessage } from '../../utils/errors.js';
import {
  ExtensionUpdateState,
  extensionUpdatesReducer,
  initialExtensionUpdatesState,
} from '../state/extensions.js';
import { useCallback, useEffect, useMemo, useReducer, useRef } from 'react';
import type { UseHistoryManagerReturn } from './useHistoryManager.js';
import {
  MessageType,
  type ConfirmationRequest,
  type SettingInputRequest,
  type PluginChoiceRequest,
} from '../types.js';
import { checkExhaustive } from '../../utils/checks.js';

type ConfirmationRequestWrapper = {
  prompt: React.ReactNode;
  onConfirm: (confirmed: boolean) => void;
};

// 【補足】判別可能ユニオン型（discriminated union）。type フィールドの値で分岐でき、
// switch の default で checkExhaustive(action) を呼ぶことで、ケースの書き漏れをコンパイル時に検出する
// （Java の sealed interface + switch パターンマッチングに近い）。
type ConfirmationRequestAction =
  | { type: 'add'; request: ConfirmationRequestWrapper }
  | { type: 'remove'; request: ConfirmationRequestWrapper };

function confirmationRequestsReducer(
  state: ConfirmationRequestWrapper[],
  action: ConfirmationRequestAction,
): ConfirmationRequestWrapper[] {
  switch (action.type) {
    case 'add':
      return [...state, action.request];
    case 'remove':
      return state.filter((r) => r !== action.request);
    default:
      checkExhaustive(action);
      return state;
  }
}

// 【補足】確認要求には AbortSignal（中断シグナル）や isCurrent()（要求がまだ有効か）が付くことがある。
// このフックはそれらを監視し、要求が中断・失効したら自動的に onConfirm(false) で決着させてキューから外す。
// 処理の流れ:
//   1. addConfirmUpdateExtensionRequest() で元の要求を wrappedRequest に包み、キューに 'add' する。
//   2. settle() は一度だけ実行される決着処理（settled フラグで二重実行を防止）。
//      abort リスナーの解除、所有集合からの削除、キューからの 'remove'、元の onConfirm 呼び出しを行う。
//      最終的な confirmed は「ユーザーが承認」かつ「中断されていない」かつ「まだ有効」のときだけ true。
//   3. signal / isCurrent を持つ要求は ownedRequests に登録し、
//      毎レンダリング後の effect で isCurrent() === false になっていれば cancel（= settle(false)）する。
//   4. アンマウント時は dispose（= settle(false, false)。キュー操作はせず元の要求だけ false で決着）する。
export const useConfirmUpdateRequests = () => {
  const ownedRequests = useRef(
    new Set<{
      cancel: () => void;
      dispose: () => void;
      isCurrent?: () => boolean;
    }>(),
  );
  // 【補足】依存配列なしの useEffect は毎レンダリング後に実行される。
  // 集合をスプレッドでコピーしてから回すのは、cancel() の中で集合から delete されるため。
  useEffect(() => {
    for (const owned of [...ownedRequests.current]) {
      if (owned.isCurrent?.() === false) owned.cancel();
    }
  });
  useEffect(
    () => () => {
      for (const owned of [...ownedRequests.current]) owned.dispose();
    },
    [],
  );
  const [
    confirmUpdateExtensionRequests,
    dispatchConfirmUpdateExtensionRequests,
  ] = useReducer(confirmationRequestsReducer, []);
  const addConfirmUpdateExtensionRequest = useCallback(
    (original: ConfirmationRequest) => {
      let settled = false;
      const settle = (confirmed: boolean, remove = true) => {
        if (settled) return;
        settled = true;
        original.signal?.removeEventListener('abort', abort);
        ownedRequests.current.delete(lifetime);
        if (remove)
          dispatchConfirmUpdateExtensionRequests({
            type: 'remove',
            request: wrappedRequest,
          });
        original.onConfirm(
          confirmed &&
            !original.signal?.aborted &&
            original.isCurrent?.() !== false,
        );
      };
      const abort = () => settle(false);
      const lifetime = {
        cancel: abort,
        dispose: () => settle(false, false),
        isCurrent: original.isCurrent,
      };
      const wrappedRequest = {
        prompt: original.prompt,
        onConfirm: (confirmed: boolean) => settle(confirmed),
      };
      // 【補足】追加する前から既に中断／失効している要求は、キューに積まずに即座に false で決着させる。
      // なお settle/abort/lifetime/wrappedRequest は相互に参照し合っているが、
      // const 関数内での参照は呼び出し時に解決されるので、宣言順の問題は起きない。
      if (original.signal?.aborted || original.isCurrent?.() === false) {
        settle(false, false);
        return;
      }
      if (original.signal || original.isCurrent) {
        original.signal?.addEventListener('abort', abort, { once: true });
        ownedRequests.current.add(lifetime);
      }
      dispatchConfirmUpdateExtensionRequests({
        type: 'add',
        request: wrappedRequest,
      });
    },
    [dispatchConfirmUpdateExtensionRequests],
  );
  return {
    addConfirmUpdateExtensionRequest,
    confirmUpdateExtensionRequests,
    dispatchConfirmUpdateExtensionRequests,
  };
};

type SettingInputRequestWrapper = {
  settingName: string;
  settingDescription: string;
  sensitive: boolean;
  onSubmit: (value: string) => void;
  onCancel: () => void;
};

type SettingInputRequestAction =
  | { type: 'add'; request: SettingInputRequestWrapper }
  | { type: 'remove'; request: SettingInputRequestWrapper };

function settingInputRequestsReducer(
  state: SettingInputRequestWrapper[],
  action: SettingInputRequestAction,
): SettingInputRequestWrapper[] {
  switch (action.type) {
    case 'add':
      return [...state, action.request];
    case 'remove':
      return state.filter((r) => r !== action.request);
    default:
      checkExhaustive(action);
      return state;
  }
}

export const useSettingInputRequests = () => {
  const [settingInputRequests, dispatchSettingInputRequests] = useReducer(
    settingInputRequestsReducer,
    [],
  );
  const addSettingInputRequest = useCallback(
    (original: SettingInputRequest) => {
      const wrappedRequest: SettingInputRequestWrapper = {
        settingName: original.settingName,
        settingDescription: original.settingDescription,
        sensitive: original.sensitive,
        onSubmit: (value: string) => {
          // Remove it from the outstanding list of requests by identity.
          // 未処理の要求リストから、同一性（参照の一致）で取り除く。
          dispatchSettingInputRequests({
            type: 'remove',
            request: wrappedRequest,
          });
          original.onSubmit(value);
        },
        onCancel: () => {
          dispatchSettingInputRequests({
            type: 'remove',
            request: wrappedRequest,
          });
          original.onCancel();
        },
      };
      dispatchSettingInputRequests({
        type: 'add',
        request: wrappedRequest,
      });
    },
    [dispatchSettingInputRequests],
  );
  return {
    addSettingInputRequest,
    settingInputRequests,
    dispatchSettingInputRequests,
  };
};

type PluginChoiceRequestWrapper = {
  marketplaceName: string;
  plugins: Array<{ name: string; description?: string }>;
  onSelect: (pluginName: string) => void;
  onCancel: () => void;
};

type PluginChoiceRequestAction =
  | { type: 'add'; request: PluginChoiceRequestWrapper }
  | { type: 'remove'; request: PluginChoiceRequestWrapper };

function pluginChoiceRequestsReducer(
  state: PluginChoiceRequestWrapper[],
  action: PluginChoiceRequestAction,
): PluginChoiceRequestWrapper[] {
  switch (action.type) {
    case 'add':
      return [...state, action.request];
    case 'remove':
      return state.filter((r) => r !== action.request);
    default:
      checkExhaustive(action);
      return state;
  }
}

export const usePluginChoiceRequests = () => {
  const [pluginChoiceRequests, dispatchPluginChoiceRequests] = useReducer(
    pluginChoiceRequestsReducer,
    [],
  );
  const addPluginChoiceRequest = useCallback(
    (original: PluginChoiceRequest) => {
      const wrappedRequest: PluginChoiceRequestWrapper = {
        marketplaceName: original.marketplaceName,
        plugins: original.plugins,
        onSelect: (pluginName: string) => {
          dispatchPluginChoiceRequests({
            type: 'remove',
            request: wrappedRequest,
          });
          original.onSelect(pluginName);
        },
        onCancel: () => {
          dispatchPluginChoiceRequests({
            type: 'remove',
            request: wrappedRequest,
          });
          original.onCancel();
        },
      };
      dispatchPluginChoiceRequests({
        type: 'add',
        request: wrappedRequest,
      });
    },
    [dispatchPluginChoiceRequests],
  );
  return {
    addPluginChoiceRequest,
    pluginChoiceRequests,
    dispatchPluginChoiceRequests,
  };
};

export const useExtensionUpdates = (
  extensionManager: ExtensionManager,
  addItem: UseHistoryManagerReturn['addItem'],
  cwd: string,
) => {
  const [extensionsUpdateState, dispatchExtensionStateUpdate] = useReducer(
    extensionUpdatesReducer,
    initialExtensionUpdatesState,
  );
  const extensions = extensionManager.getLoadedExtensions();

  // 【補足】更新確認フェーズ: 状態が未設定または UNKNOWN の拡張機能があれば、
  // checkForAllExtensionUpdates() で全拡張機能の更新有無を確認する。
  // BATCH_CHECK_START / END で「確認中」のカウンタを増減し、確認中は下の通知 effect を走らせない。
  // 【補足】useEffect のコールバック自体は async にできないため、即時実行の async 関数（IIFE）で包んでいる。
  useEffect(() => {
    (async () => {
      const extensionsToCheck = extensions.filter((extension) => {
        const currentStatus = extensionsUpdateState.extensionStatuses.get(
          extension.name,
        );
        if (!currentStatus) return true;
        const currentState = currentStatus.status;
        return !currentState || currentState === ExtensionUpdateState.UNKNOWN;
      });
      if (extensionsToCheck.length === 0) return;
      dispatchExtensionStateUpdate({ type: 'BATCH_CHECK_START' });
      await extensionManager.checkForAllExtensionUpdates(
        (extensionName: string, state: ExtensionUpdateState) => {
          dispatchExtensionStateUpdate({
            type: 'SET_STATE',
            payload: { name: extensionName, state },
          });
        },
      );
      dispatchExtensionStateUpdate({ type: 'BATCH_CHECK_END' });
    })();
  }, [
    extensions,
    extensionManager,
    extensionsUpdateState.extensionStatuses,
    dispatchExtensionStateUpdate,
  ]);

  // 【補足】更新適用／通知フェーズ: 確認が終わったら、UPDATE_AVAILABLE かつ未処理の拡張機能について
  //   - installMetadata.autoUpdate が有効なら updateExtension() で自動更新し、結果（成功・警告・失敗）を履歴に表示
  //   - 無効なら件数を数え、最後に「/extensions list を実行してください」という案内を 1 回だけ表示
  // を行う。
  useEffect(() => {
    if (extensionsUpdateState.batchChecksInProgress > 0) {
      return;
    }

    let extensionsWithUpdatesCount = 0;
    for (const extension of extensions) {
      const currentState = extensionsUpdateState.extensionStatuses.get(
        extension.name,
      );
      if (
        !currentState ||
        currentState.processed ||
        currentState.status !== ExtensionUpdateState.UPDATE_AVAILABLE
      ) {
        continue;
      }

      // Mark as processed immediately to avoid re-triggering.
      // 再トリガーを避けるため、すぐに処理済みとしてマークする。
      // 【補足】この dispatch で状態が変わると effect が再実行されるが、processed=true なので continue される。
      dispatchExtensionStateUpdate({
        type: 'SET_PROCESSED',
        payload: { name: extension.name, processed: true },
      });

      if (extension.installMetadata?.autoUpdate) {
        extensionManager
          .updateExtension(
            extension,
            currentState.status,
            (extensionName, state) => {
              dispatchExtensionStateUpdate({
                type: 'SET_STATE',
                payload: { name: extensionName, state },
              });
            },
          )
          .then((result) => {
            if (!result) return;
            if (result.warnings?.length) {
              addItem(
                {
                  type: MessageType.WARNING,
                  text: `Extension "${getExtensionDisplayName(extension, getCurrentLanguage())}" updated with warnings: ${result.warnings.map((warning) => `${warning.code}: ${warning.error}`).join('; ')}.`,
                },
                Date.now(),
              );
              return;
            }
            addItem(
              {
                type: MessageType.INFO,
                text: `Extension "${getExtensionDisplayName(extension, getCurrentLanguage())}" successfully updated: ${result.originalVersion} → ${result.updatedVersion}.`,
              },
              Date.now(),
            );
          })
          .catch((error) => {
            addItem(
              {
                type: MessageType.ERROR,
                text: getErrorMessage(error),
              },
              Date.now(),
            );
          });
      } else {
        extensionsWithUpdatesCount++;
      }
    }
    if (extensionsWithUpdatesCount > 0) {
      const s = extensionsWithUpdatesCount > 1 ? 's' : '';
      addItem(
        {
          type: MessageType.INFO,
          text: `You have ${extensionsWithUpdatesCount} extension${s} with an update available, run "/extensions list" for more information.`,
        },
        Date.now(),
      );
    }
  }, [extensions, extensionManager, extensionsUpdateState, addItem, cwd]);

  // 【補足】内部状態（名前 → { status, processed }）から、表示用に「名前 → status」だけの Map を作る。
  const extensionsUpdateStateComputed = useMemo(() => {
    const result = new Map<string, ExtensionUpdateState>();
    for (const [
      key,
      value,
    ] of extensionsUpdateState.extensionStatuses.entries()) {
      result.set(key, value.status);
    }
    return result;
  }, [extensionsUpdateState]);

  return {
    extensionsUpdateState: extensionsUpdateStateComputed,
    extensionsUpdateStateInternal: extensionsUpdateState.extensionStatuses,
    dispatchExtensionStateUpdate,
  };
};
