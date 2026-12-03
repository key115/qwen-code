/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import React, {
  useContext,
  useEffect,
  useReducer,
  useRef,
  useState,
} from 'react';
import {
  coreEvents,
  CoreEvent,
  runLogger,
  type Config,
  type Model,
} from '@qwen-code/core';

// 【補足】このファイルの役割: core パッケージの Config（CLI の設定・モデル・セッション情報などを束ねる中心オブジェクト）を
// UI に配る Context と、モデル情報を表示用に取得する 2 つのフック（useModelList / useModel）を提供する。
// useConfig() は多数のコンポーネントから使われる。useModelList はモデル選択ダイアログ、
// useModel はヘッダーやフッターのモデル名表示など【推測】で使う。
// 2 つのフックはどちらも coreEvents（core 側のイベントバス）のモデル変更イベントを購読して再取得する。
export const ConfigContext = React.createContext<Config | undefined>(undefined);

export const useConfig = () => {
  const context = useContext(ConfigContext);
  if (context === undefined) {
    throw new Error('useConfig must be used within a ConfigProvider');
  }
  return context;
};

/** A view snapshot of the same provider directory used by inference. */
// 推論に使うものと同じプロバイダーディレクトリから取得した、表示用のスナップショット。
export function useModelList(
  config: Config | undefined,
  refreshRevision: number,
  initialModels: readonly Model[] = [],
): readonly Model[] {
  // 【補足】useReducer を「呼ぶたびに数値を 1 増やすカウンター」として使い、reload() で再取得のきっかけを作る。
  // eventRevision を下の useEffect の依存配列に入れているので、値が変わるとモデル一覧を取り直す。
  // ModelChanged は自分のセッションのものだけ反応し、ModelInfoChanged（モデル情報自体の更新）は常に反応する。
  const [eventRevision, reload] = useReducer((value: number) => value + 1, 0);
  useEffect(() => {
    const onModelChanged = (event: { sessionId: string }) => {
      if (event.sessionId === config?.getSessionId()) reload();
    };
    coreEvents.on(CoreEvent.ModelChanged, onModelChanged);
    coreEvents.on(CoreEvent.ModelInfoChanged, reload);
    return () => {
      coreEvents.off(CoreEvent.ModelChanged, onModelChanged);
      coreEvents.off(CoreEvent.ModelInfoChanged, reload);
    };
  }, [config]);
  const identity = config?.getModelRequestIdentity();
  const sessionId = config?.getSessionId();
  const [snapshot, setSnapshot] = useState<{
    config: Config;
    identity: string;
    sessionId: string;
    models: readonly Model[];
  }>();
  // 【補足】モデル一覧を非同期で取得する。結果が返るまでの間に設定（identity: 認証やエンドポイントの識別子）や
  // セッションが変わっていたら、古い結果として捨てる。cancelled はクリーンアップ後の結果を無視するためのフラグ。
  // 取得失敗はデバッグログに残すだけで、画面には initialModels を出し続ける。
  useEffect(() => {
    if (!config) return;
    let cancelled = false;
    void config
      .getModelProviderManager()
      .listModels()
      .then(
        (models) => {
          if (
            !cancelled &&
            identity === config.getModelRequestIdentity() &&
            sessionId === config.getSessionId()
          ) {
            setSnapshot({ config, identity, sessionId, models });
          }
        },
        (error: unknown) =>
          runLogger.debug('[ui] Model list query failed', error),
      );
    return () => {
      cancelled = true;
    };
  }, [config, identity, sessionId, refreshRevision, eventRevision]);
  // 【補足】スナップショットが「今の config / identity / sessionId」で取ったものと一致するときだけ使う。
  // 切り替え直後の、まだ新しい一覧が取れていない間は initialModels（呼び出し元が渡す初期値）を返す。
  return snapshot !== undefined &&
    snapshot.config === config &&
    snapshot.identity === identity &&
    snapshot.sessionId === sessionId
    ? snapshot.models
    : initialModels;
}

// 只持有组件展示状态；目录缓存和刷新仍由所属会话的 provider 管理。
// （上の中国語コメントの訳）このフックは表示用の状態だけを持つ。モデル一覧のキャッシュや更新は、
// 引き続きそのセッションが持つプロバイダー（provider）側が管理する。
// 【補足】modelKey を省略すると現在のモデル（config.getModel()）を、それも空ならデフォルト指定のモデルを解決して返す。
export function useModel(config: Config, modelKey?: string): Model | undefined {
  const [eventRevision, reload] = useReducer((value: number) => value + 1, 0);
  useEffect(() => {
    const onModelChanged = (event: { sessionId: string }) => {
      if (event.sessionId === config.getSessionId()) reload();
    };
    coreEvents.on(CoreEvent.ModelChanged, onModelChanged);
    coreEvents.on(CoreEvent.ModelInfoChanged, reload);
    return () => {
      coreEvents.off(CoreEvent.ModelChanged, onModelChanged);
      coreEvents.off(CoreEvent.ModelInfoChanged, reload);
    };
  }, [config]);
  const key = modelKey ?? config.getModel();
  const identity = config.getModelRequestIdentity();
  const sessionId = config.getSessionId();
  // 【補足】current は「最新の引数」を常に保持する ref。非同期処理の完了時に、
  // 開始時の値と今の値を比べて、古いリクエストの結果で上書きしないために使う。
  const current = useRef({ config, key, identity, sessionId });
  current.current = { config, key, identity, sessionId };
  const [resolved, setResolved] = useState<{
    config: Config;
    key: string;
    identity: string;
    sessionId: string;
    model: Model | undefined;
  }>();
  useEffect(() => {
    // 【補足】古い結果を捨てる仕組み（競合状態 race condition 対策）:
    // 1. load() を呼ぶたびに revision を進め、その番号を request として控える。
    // 2. await の後、アンマウント済み（disposed）、より新しい load が始まった（request !== revision）、
    //    または config / key / identity / sessionId が変わっていたら結果を捨てる。
    // 3. どれにも当てはまらなければ、取得したモデルを resolved に保存する。
    let disposed = false;
    let revision = 0;
    const load = async () => {
      const request = ++revision;
      const requestKey = modelKey ?? config.getModel();
      const requestIdentity = config.getModelRequestIdentity();
      const requestSessionId = config.getSessionId();
      let model: Model | undefined;
      try {
        const manager = config.getModelProviderManager();
        model = requestKey
          ? await manager.getModel(requestKey)
          : (await manager.listModels()).find(
              (entry) => entry.isDefault === true && entry.enabled !== false,
            );
      } catch (error) {
        // 【補足】ログ文言（中国語）の意味:「モデル表示用の問い合わせに失敗」。失敗時は model が undefined のまま進む。
        runLogger.debug('[ui] 模型展示查询失败:', error);
      }
      if (
        disposed ||
        request !== revision ||
        current.current.config !== config ||
        current.current.key !== requestKey ||
        requestIdentity !== config.getModelRequestIdentity() ||
        requestSessionId !== config.getSessionId()
      )
        return;
      setResolved({
        config,
        key: requestKey,
        identity: requestIdentity,
        sessionId: requestSessionId,
        model,
      });
    };
    void load();
    return () => {
      disposed = true;
      revision++;
    };
  }, [config, key, identity, sessionId, modelKey, eventRevision]);
  return resolved?.config === config &&
    resolved.key === key &&
    resolved.identity === identity &&
    resolved.sessionId === sessionId
    ? resolved.model
    : undefined;
}
