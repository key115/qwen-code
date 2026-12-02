/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useCallback, useEffect } from 'react';
import {
  AuthType,
  qwenOAuth2Events,
  QwenOAuth2Event,
  type DeviceAuthorizationData,
} from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: Qwen OAuth（デバイス認可フロー / Device Authorization Grant）
// の進行状況を UI 用の state として保持する React フック useQwenAuth を提供する。
// - 呼び出し元: packages/cli/src/ui/auth/useAuth.ts（認証ダイアログ全体を管理するフック）。
// - 実際の OAuth 通信（デバイスコード取得・トークンのポーリング）は
//   packages/core/src/qwen/qwenOAuth2.ts が行い、進捗を EventEmitter qwenOAuth2Events で通知する。
//   このフックはそのイベントを購読して state に写し取る「橋渡し」役。
// - 流れ: core が AuthUri（ユーザーに見せる URL とユーザーコード）を emit → state.deviceAuth に保存し
//   'polling' へ → AuthProgress で success/error/timeout/rate_limit などに遷移 → UI が表示を切り替える。

// 【補足】UI に渡す Qwen OAuth の状態。authStatus は文字列リテラルのユニオン型
// （Java の enum に近いが、実体はただの文字列）。
export interface QwenAuthState {
  deviceAuth: DeviceAuthorizationData | null;
  authStatus:
    | 'idle'
    | 'polling'
    | 'success'
    | 'error'
    | 'timeout'
    | 'rate_limit';
  authMessage: string | null;
}

// 【補足】Qwen OAuth 以外の外部認証フローの表示用情報（タイトル・メッセージ・詳細）。
// 【補足】基準コミット時点ではどこからも import されていない（useAuth.ts は同じ形の型を
// インラインで定義している）。
export interface ExternalAuthState {
  title: string;
  message: string;
  detail?: string;
}

// 【補足】引数:
// - pendingAuthType: これから実行しようとしている認証方式。QWEN_OAUTH のときだけ動作する。
// - isAuthenticating: 認証処理中かどうか。false になるとリスナーを解除し state をリセットする。
// 戻り値: qwenAuthState（表示用状態）と cancelQwenAuth（ユーザーがキャンセルしたとき呼ぶ関数）。
export const useQwenAuth = (
  pendingAuthType: AuthType | undefined,
  isAuthenticating: boolean,
) => {
  const [qwenAuthState, setQwenAuthState] = useState<QwenAuthState>({
    deviceAuth: null,
    authStatus: 'idle',
    authMessage: null,
  });

  const isQwenAuth = pendingAuthType === AuthType.QWEN_OAUTH;

  // Set up event listeners when authentication starts
  // 認証が始まったらイベントリスナーを登録する
  // 【補足】useEffect は依存配列 [isQwenAuth, isAuthenticating] が変わるたびに再実行され、
  // 前回の return で返したクリーンアップ関数が先に呼ばれる（購読の付け外しが自動で対になる）。
  useEffect(() => {
    if (!isQwenAuth || !isAuthenticating) {
      // Reset state when not authenticating or not Qwen auth
      // 認証中でない、または Qwen 認証でない場合は状態をリセットする
      setQwenAuthState({
        deviceAuth: null,
        authStatus: 'idle',
        authMessage: null,
      });
      return;
    }

    setQwenAuthState((prev) => ({
      ...prev,
      authStatus: 'idle',
    }));

    // Set up event listeners
    // イベントリスナーを用意する
    // 【補足】core から受け取ったデバイス認可データ（URL・ユーザーコード・有効期限など）を
    // 必要なフィールドだけコピーして保存し、状態を 'polling'（トークン取得待ち）にする。
    // setState に関数を渡す形（prev => ...）なので、直前の state を基に安全に更新できる。
    const handleDeviceAuth = (deviceAuth: DeviceAuthorizationData) => {
      setQwenAuthState((prev) => ({
        ...prev,
        deviceAuth: {
          verification_uri: deviceAuth.verification_uri,
          verification_uri_complete: deviceAuth.verification_uri_complete,
          user_code: deviceAuth.user_code,
          expires_in: deviceAuth.expires_in,
          device_code: deviceAuth.device_code,
        },
        authStatus: 'polling',
      }));
    };

    const handleAuthProgress = (
      status: 'success' | 'error' | 'polling' | 'timeout' | 'rate_limit',
      message?: string,
    ) => {
      setQwenAuthState((prev) => ({
        ...prev,
        authStatus: status,
        authMessage: message || null,
      }));
    };

    // Add event listeners
    // イベントリスナーを登録する
    qwenOAuth2Events.on(QwenOAuth2Event.AuthUri, handleDeviceAuth);
    qwenOAuth2Events.on(QwenOAuth2Event.AuthProgress, handleAuthProgress);

    // Cleanup event listeners when component unmounts or auth finishes
    // コンポーネントのアンマウント時や認証終了時にイベントリスナーを解除する
    // 【補足】解除しないと、同じハンドラーが多重登録されたりアンマウント後に setState が
    // 呼ばれたりする（メモリリーク・警告の原因）。
    return () => {
      qwenOAuth2Events.off(QwenOAuth2Event.AuthUri, handleDeviceAuth);
      qwenOAuth2Events.off(QwenOAuth2Event.AuthProgress, handleAuthProgress);
    };
  }, [isQwenAuth, isAuthenticating]);

  const cancelQwenAuth = useCallback(() => {
    // Emit cancel event to stop polling
    // キャンセルイベントを発行してポーリングを止める
    // 【補足】UI → core 方向の通知。qwenOAuth2.ts 側が AuthCancel を once で購読しており、
    // それを受けてトークンのポーリングループを中断する。
    qwenOAuth2Events.emit(QwenOAuth2Event.AuthCancel);

    setQwenAuthState({
      deviceAuth: null,
      authStatus: 'idle',
      authMessage: null,
    });
  }, []);

  return {
    qwenAuthState,
    cancelQwenAuth,
  };
};
