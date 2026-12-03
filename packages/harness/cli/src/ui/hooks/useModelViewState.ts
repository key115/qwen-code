/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import {
  type Config,
  CoreEvent,
  coreEvents,
  type ReasoningEffortLevel,
} from '@qwen-code/core';
import {
  getPreferredContextWindow,
  getPreferredReasoningEffort,
} from '../../utils/modelPreference.js';
import { useModel } from '../contexts/ConfigContext.js';

// 【補足】このファイルの役割: 現在のモデル名・推論強度（reasoning effort）・コンテキストウィンドウ長を
// UI 用の state として持ち、コアのイベントで常に最新に保つフック。
// - packages/harness/cli/src/ui/AppContainer.tsx から呼ばれ、フッターのモデル表示や /model の現在値に使われる。
// - setter も返すのは、リモートセッション接続時などに外側から値を上書きする必要があるため。
// - 推論強度・ウィンドウ長の「好み」は ../../utils/modelPreference.js の get*() で設定とモデル定義から決める。
export interface UseModelViewStateReturn {
  currentModel: string;
  setCurrentModel: (model: string) => void;
  currentReasoningEffort: ReasoningEffortLevel | undefined;
  setCurrentReasoningEffort: (
    reasoningEffort: ReasoningEffortLevel | undefined,
  ) => void;
  currentContextWindow: number | undefined;
  setCurrentContextWindow: (contextWindow: number | undefined) => void;
}

/**
 * Owns model selection and effort state with the matching CoreEvent listeners.
 *
 * - currentModel stays in sync with `CoreEvent.ModelChanged` and is also
 *   writable so the remote session controller can mirror the controller's
 *   active model.
 */
// 対応する CoreEvent のリスナーとともに、モデル選択と推論の強度を管理する。
// currentModel は CoreEvent.ModelChanged に同期する。
// また、リモートセッションのコントローラーが、接続先のコントローラーで有効なモデルを反映できるよう、書き込みも許可する。
export function useModelViewState(config: Config): UseModelViewStateReturn {
  const [currentModel, setCurrentModel] = useState(config.getModel());
  const listed = useModel(config);
  const [currentReasoningEffort, setCurrentReasoningEffort] = useState(
    getPreferredReasoningEffort(config, listed),
  );
  const [currentContextWindow, setCurrentContextWindow] = useState(
    getPreferredContextWindow(config, listed),
  );

  // 【補足】購読するイベントは 4 種類:
  //   1. ModelChanged: モデル切り替え。自セッション宛て（sessionId 一致）のときだけ再取得する。
  //   2. ModelInfoChanged: モデル一覧やメタデータの更新。同じく再取得する。
  //   3. ReasoningEffortChanged / 4. ContextWindowChanged: 値がペイロードに入っているのでそのまま反映。
  // listed（一覧上の現在モデル定義）が変わると effect が登録し直され、クロージャ内の listed も新しくなる。
  useEffect(() => {
    const refreshModelSnapshot = () => {
      setCurrentModel(config.getModel());
      // 【補足】一覧上の定義が現在のモデルと一致する場合だけモデル固有の既定値を参照する。
      // モデル切り替え直後で listed がまだ古いとき、別モデルの既定値を誤って使わないため。
      const model = listed?.key === config.getModel() ? listed : undefined;
      setCurrentReasoningEffort(getPreferredReasoningEffort(config, model));
      setCurrentContextWindow(getPreferredContextWindow(config, model));
    };
    const handleModelChanged = (payload: { sessionId: string }) => {
      if (payload.sessionId === config.getSessionId()) refreshModelSnapshot();
    };
    const handleModelInfoChanged = refreshModelSnapshot;
    const handleReasoningEffortChanged = (payload: {
      reasoningEffort?: ReasoningEffortLevel;
    }) => {
      setCurrentReasoningEffort(payload.reasoningEffort);
    };
    const handleContextWindowChanged = (payload: {
      contextWindow?: number;
    }) => {
      setCurrentContextWindow(payload.contextWindow);
    };
    coreEvents.on(CoreEvent.ModelChanged, handleModelChanged);
    coreEvents.on(CoreEvent.ModelInfoChanged, handleModelInfoChanged);
    coreEvents.on(
      CoreEvent.ReasoningEffortChanged,
      handleReasoningEffortChanged,
    );
    coreEvents.on(CoreEvent.ContextWindowChanged, handleContextWindowChanged);
    return () => {
      coreEvents.off(CoreEvent.ModelChanged, handleModelChanged);
      coreEvents.off(CoreEvent.ModelInfoChanged, handleModelInfoChanged);
      coreEvents.off(
        CoreEvent.ReasoningEffortChanged,
        handleReasoningEffortChanged,
      );
      coreEvents.off(
        CoreEvent.ContextWindowChanged,
        handleContextWindowChanged,
      );
    };
  }, [config, listed]);

  // 【補足】config や listed が差し替わったとき（例: 一覧の読み込み完了）に、イベントを待たず即座に同期し直す。
  useEffect(() => {
    const model = listed;
    setCurrentModel(config.getModel());
    setCurrentReasoningEffort(getPreferredReasoningEffort(config, model));
    setCurrentContextWindow(getPreferredContextWindow(config, model));
  }, [config, listed]);

  return {
    currentModel,
    setCurrentModel,
    currentReasoningEffort,
    setCurrentReasoningEffort,
    currentContextWindow,
    setCurrentContextWindow,
  };
}
