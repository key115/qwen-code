/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DaemonClient,
  DaemonSettingDescriptor,
  DaemonWorkspaceSettingsStatus,
} from '@qwen-code/sdk/daemon';
import {
  loadVoiceSettings,
  type VoiceWorkspaceTarget,
} from './voice-workspace-target';

// 【補足】このファイルの役割: 音声入力の対象ワークスペースの設定（特に `voiceModel`）をデーモンから
// 読み込む React フック。App.tsx が useVoiceWorkspaceSettings() を呼び、`/model --voice` の
// モデル選択や音声ボタンの有効判定に使う。対象がワークスペース修飾ルート（workspace-qualified、
// 非プライマリのワークスペース）のときだけ取得し、レガシーのプライマリでは何もしない。

// 【補足】フックの戻り値。descriptor は settings の中の voiceModel 項目、reload は再取得関数。
interface VoiceWorkspaceSettingsState {
  descriptor: DaemonSettingDescriptor | undefined;
  status: DaemonWorkspaceSettingsStatus | undefined;
  reload: () => Promise<DaemonWorkspaceSettingsStatus | undefined>;
}

// 【補足】引数:
//   client      … デーモン API クライアント
//   target      … voice-workspace-target.ts の resolveVoiceWorkspaceTarget() で決めた送信先
//   enabled     … false なら取得しない
//   revisionKey … 設定が変わったことを示す任意の文字列。変わると再取得が走る
// 非同期の競合対策（古いレスポンスで新しい状態を上書きしない）:
//   - requestRef: 取得要求ごとに増える通し番号。完了時に最新番号と一致するときだけ反映する。
//   - currentRequestKeyRef: 現在の (ownerKey, revisionKey)。描画のたびに更新され、古いクロージャの
//     reload() が呼ばれても何もしないようにする。
//   - state.ownerKey: どの対象の結果かを記録し、対象が切り替わった直後に前の対象の結果を見せない。
export function useVoiceWorkspaceSettings(
  client: DaemonClient,
  target: VoiceWorkspaceTarget | undefined,
  enabled: boolean,
  revisionKey: string,
): VoiceWorkspaceSettingsState {
  const requestRef = useRef(0);
  const ownerKey =
    enabled && target?.route === 'workspace-qualified'
      ? target.ownerKey
      : undefined;
  const requestKey = ownerKey
    ? JSON.stringify([ownerKey, revisionKey])
    : undefined;
  const currentRequestKeyRef = useRef(requestKey);
  currentRequestKeyRef.current = requestKey;
  const [state, setState] = useState<{
    ownerKey: string | undefined;
    status: DaemonWorkspaceSettingsStatus | undefined;
  }>({
    ownerKey,
    status: undefined,
  });

  const reload = useCallback(async () => {
    const key = requestKey;
    if (currentRequestKeyRef.current !== key) return undefined;
    const request = ++requestRef.current;
    if (
      !key ||
      !ownerKey ||
      !target ||
      target.route !== 'workspace-qualified'
    ) {
      setState({
        ownerKey,
        status: undefined,
      });
      return undefined;
    }

    setState((current) =>
      current.ownerKey === ownerKey
        ? current
        : {
            ownerKey,
            status: undefined,
          },
    );
    try {
      const status = await loadVoiceSettings(client, target);
      if (
        request === requestRef.current &&
        currentRequestKeyRef.current === key
      ) {
        setState({ ownerKey, status });
      }
      return status;
    } catch {
      return undefined;
    }
  }, [client, ownerKey, requestKey, target]);
  // 【補足】effect のクリーンアップで番号を進め、実行中の取得結果を無効化する（アンマウント・依存変化時）。
  const invalidate = useCallback(() => {
    requestRef.current++;
  }, []);

  useEffect(() => {
    void reload();
    return invalidate;
  }, [invalidate, reload]);

  // 【補足】保持している結果が現在の対象のものでなければ未取得扱いにする。
  const current = state.ownerKey === ownerKey ? state : undefined;
  return {
    status: current?.status,
    descriptor: current?.status?.settings.find(
      (setting) => setting.key === 'voiceModel',
    ),
    reload,
  };
}
