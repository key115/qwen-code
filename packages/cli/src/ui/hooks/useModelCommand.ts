/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /model コマンドで開く「モデル選択ダイアログ」の開閉状態と表示モードを管理するフック。
// 同じダイアログを用途別のモードで開ける: 通常（メインモデル）のほか、fast（軽量タスク用）、advisor、voice（音声）、
// vision（画像理解）、compaction（履歴圧縮用）、image（画像生成）用のモデル選択。
// persistScope は選択結果の保存先（'workspace' = プロジェクト設定、'user' = ユーザー設定）。
// 主な呼び出し元: ui/AppContainer.tsx（スラッシュコマンドの dialog アクションから openModelDialog が呼ばれる）。
import { useState, useCallback } from 'react';

type ModelDialogPersistScope = 'workspace' | 'user';

interface UseModelCommandReturn {
  isModelDialogOpen: boolean;
  isFastModelMode: boolean;
  isAdvisorModelMode: boolean;
  isVoiceModelMode: boolean;
  isVisionModelMode: boolean;
  isCompactionModelMode: boolean;
  isImageModelMode: boolean;
  modelDialogPersistScope: ModelDialogPersistScope | undefined;
  openModelDialog: (options?: {
    fastModelMode?: boolean;
    advisorModelMode?: boolean;
    voiceModelMode?: boolean;
    visionModelMode?: boolean;
    compactionModelMode?: boolean;
    imageModelMode?: boolean;
    persistScope?: ModelDialogPersistScope;
  }) => void;
  closeModelDialog: () => void;
}

export const useModelCommand = (): UseModelCommandReturn => {
  const [isModelDialogOpen, setIsModelDialogOpen] = useState(false);
  const [isFastModelMode, setIsFastModelMode] = useState(false);
  const [isAdvisorModelMode, setIsAdvisorModelMode] = useState(false);
  const [isVoiceModelMode, setIsVoiceModelMode] = useState(false);
  const [isVisionModelMode, setIsVisionModelMode] = useState(false);
  const [isCompactionModelMode, setIsCompactionModelMode] = useState(false);
  const [isImageModelMode, setIsImageModelMode] = useState(false);
  const [modelDialogPersistScope, setModelDialogPersistScope] = useState<
    ModelDialogPersistScope | undefined
  >(undefined);

  const openModelDialog = useCallback(
    (options?: {
      fastModelMode?: boolean;
      advisorModelMode?: boolean;
      voiceModelMode?: boolean;
      visionModelMode?: boolean;
      compactionModelMode?: boolean;
      imageModelMode?: boolean;
      persistScope?: ModelDialogPersistScope;
    }) => {
      const advisorModelMode = options?.advisorModelMode ?? false;
      const voiceModelMode = options?.voiceModelMode ?? false;
      const visionModelMode = options?.visionModelMode ?? false;
      const compactionModelMode = options?.compactionModelMode ?? false;
      const imageModelMode = options?.imageModelMode ?? false;
      // Modes are mutually exclusive; a specialized mode suppresses fast mode.
      // 各モードは互いに排他的であり、専用モードが指定されると fast モードは抑制される。
      // 【補足】呼び出し側は通常 1 つのモードだけを指定する想定。抑制関係は完全には対称でない:
      //   image は常に指定どおり。compaction は advisor か image で、vision は advisor・compaction・image で、
      //   voice と advisor はそれ以外の専用モードすべてで false にされる。fast はいずれかの専用モードで false。
      //   （例: advisor と compaction を同時に指定すると互いに打ち消し合って両方 false になる）
      setIsFastModelMode(
        voiceModelMode ||
          visionModelMode ||
          compactionModelMode ||
          imageModelMode ||
          advisorModelMode
          ? false
          : (options?.fastModelMode ?? false),
      );
      setIsAdvisorModelMode(
        voiceModelMode ||
          visionModelMode ||
          compactionModelMode ||
          imageModelMode
          ? false
          : advisorModelMode,
      );
      setIsVoiceModelMode(
        advisorModelMode ||
          visionModelMode ||
          compactionModelMode ||
          imageModelMode
          ? false
          : voiceModelMode,
      );
      setIsVisionModelMode(
        advisorModelMode || compactionModelMode || imageModelMode
          ? false
          : visionModelMode,
      );
      setIsCompactionModelMode(
        advisorModelMode || imageModelMode ? false : compactionModelMode,
      );
      setIsImageModelMode(imageModelMode);
      setModelDialogPersistScope(options?.persistScope);
      setIsModelDialogOpen(true);
    },
    [],
  );

  const closeModelDialog = useCallback(() => {
    setIsModelDialogOpen(false);
    setIsFastModelMode(false);
    setIsAdvisorModelMode(false);
    setIsVoiceModelMode(false);
    setIsVisionModelMode(false);
    setIsCompactionModelMode(false);
    setIsImageModelMode(false);
    setModelDialogPersistScope(undefined);
  }, []);

  return {
    isModelDialogOpen,
    isFastModelMode,
    isAdvisorModelMode,
    isVoiceModelMode,
    isVisionModelMode,
    isCompactionModelMode,
    isImageModelMode,
    modelDialogPersistScope,
    openModelDialog,
    closeModelDialog,
  };
};
