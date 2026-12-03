/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useDaemonAvailability,
  useDaemonAvailabilityController,
} from '../../availability-context.js';
import { isDaemonUnavailableError } from '../../availability.js';

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DaemonResourceOptions,
  ResourceResult,
  ResourceState,
} from '../types.js';

// 【補足】このファイルの役割: デーモンから非同期に取得するリソースの「data / loading / error」状態を
// 管理する汎用 React フック。ワークスペース系フック（useDaemonAgents, useDaemonMcp, useDaemonSkills,
// useDaemonSessions など）のほぼすべてがこれを土台にしており、client/hooks/useModelConfigurations.ts や
// components/messages/ModelPreferencesSection.tsx からも直接使われる。
// 主な特徴:
//   - デーモンが利用不可（availability が 'available' 以外）の間はリクエストを出さない。
//   - リクエスト番号（requestSeqRef）で古いレスポンスを捨てる（後発リクエストを優先）。
//   - デーモン停止由来のエラーはエラー表示にせず黙って loading を解除する（オフライン表示は別 UI の担当）。

// 【補足】ジェネリクス <T> はリソースのデータ型（Java のジェネリクスと同様）。
// 引数:
//   - load: 実際にデーモンへ問い合わせる非同期関数。呼び出し側で useCallback により参照を安定させる前提
//     （参照が変わると reload が作り直され、autoLoad 時に再取得が走る）。
//   - options.autoLoad: true ならマウント時・load 変更時に自動取得。options.enabled: false なら一切取得しない。
// 戻り値: 状態に加え、reload（再取得）、reloadWithOutcome（結果と「より新しい要求に追い越されたか」を返す）、
// replaceData（取得せずに data を差し替える。楽観的更新などに使う【推測】）。
export function useDaemonResource<T>(
  load: () => Promise<T>,
  options: DaemonResourceOptions,
): ResourceResult<T> & {
  replaceData: (data: T) => void;
  reloadWithOutcome: () => Promise<{
    data: T | undefined;
    superseded: boolean;
    error?: Error;
  }>;
} {
  const { autoLoad = false, enabled = true } = options;
  const available = useDaemonAvailability() === 'available';
  const controller = useDaemonAvailabilityController();
  const [state, setState] = useState<ResourceState<T>>({
    data: undefined,
    loading: false,
    error: undefined,
  });
  // 【補足】リクエストの通し番号。新しい読み込みや replaceData のたびに増やし、
  // await から戻った時点で番号が変わっていれば「より新しい要求がある」とみなして結果を捨てる
  // （古いレスポンスが新しい状態を上書きする競合状態（race condition）を防ぐ）。
  const requestSeqRef = useRef(0);

  // 【補足】実際の読み込み処理。onError は reloadWithOutcome がエラー内容を受け取るためのコールバック。
  const loadResource = useCallback(
    async (onError?: (error: Error) => void) => {
      // 【補足】無効化中・デーモン利用不可のときは何もせず undefined を返す。controller.getSnapshot() で
      // レンダー時点の値ではなく最新の可用性も確認している（レンダー後に切断された場合への備え）。
      if (
        !enabled ||
        !available ||
        (controller && controller.getSnapshot() !== 'available')
      )
        return undefined;
      const seq = ++requestSeqRef.current;
      setState((current) => ({
        ...current,
        loading: true,
      }));
      try {
        const data = await load();
        if (seq !== requestSeqRef.current) return undefined;
        setState({ data, loading: false, error: undefined });
        return data;
      } catch (error) {
        if (seq !== requestSeqRef.current) return undefined;
        // 【補足】デーモン停止・切断が原因のエラーは画面のエラーにしない。前回の data/error は保持したまま
        // loading だけ解除する（オフライン状態は availability 側の UI が表示する）。
        if (
          isDaemonUnavailableError(error) ||
          (controller && controller.getSnapshot() !== 'available')
        ) {
          setState((current) => ({ ...current, loading: false }));
          return undefined;
        }
        const normalized =
          error instanceof Error ? error : new Error(String(error));
        onError?.(normalized);
        setState((current) => ({
          ...current,
          loading: false,
          error: normalized,
        }));
        return undefined;
      }
    },
    [available, controller, enabled, load],
  );

  const reload = useCallback(() => loadResource(), [loadResource]);

  // 【補足】番号を進めることで、進行中の読み込みが後から完了しても差し替えたデータを上書きしないようにする。
  const replaceData = useCallback((data: T) => {
    requestSeqRef.current++;
    setState({ data, loading: false, error: undefined });
  }, []);

  // 【補足】loadResource は同期的に番号を進めてから最初の await に入るので、呼び出し直後の
  // requestSeqRef.current が「この呼び出しの番号」になる。完了後に番号が変わっていれば superseded=true
  // （別の読み込みや replaceData に追い越された）。エラーは onError 経由で取り出して返す。
  const reloadWithOutcome = useCallback(async () => {
    let error: Error | undefined;
    const pending = loadResource((caught) => {
      error = caught;
    });
    const requestSeq = requestSeqRef.current;
    const data = await pending;
    return { data, superseded: requestSeq !== requestSeqRef.current, error };
  }, [loadResource]);

  // 【補足】自動読み込み: autoLoad/enabled が true になった時、および reload（= load や可用性）が
  // 変わった時に取得する。デーモン再接続で available が true に戻ると reload が作り直され再取得される。
  useEffect(() => {
    if (!autoLoad || !enabled) return;
    void reload();
  }, [autoLoad, enabled, reload]);

  return {
    ...state,
    reload,
    reloadWithOutcome,
    replaceData,
  };
}
