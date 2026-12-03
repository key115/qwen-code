/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DaemonLiveHostInstallState,
  DaemonLiveSetupStatus,
  DaemonLiveSetupUpdate,
} from '@qwen-code/sdk';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  useDaemonAvailability,
  useDaemonAvailabilityController,
} from '../daemon/availability-context.js';
import { isDaemonUnavailableError } from '../daemon/availability.js';
import { useI18n } from '../i18n';

// 【補足】このファイルの役割: Live Voice のセットアップ状況（Qwen Live Host アプリのインストール状態、
// 権限、モデル設定など）をデーモンから取得・更新する React カスタムフック useLiveVoiceSetup を提供する。
// - 呼び出し元: client/App.tsx（結果を live/LiveVoiceSettingsCard.tsx や live/LiveVoiceButton.tsx に渡す）。
// - デーモン API: workspace.client.liveSetupStatus() / updateLiveSetup() / retryLiveHostInstall() / launchLiveHost()。
// 主な仕組み:
// 1. 画面表示・フォーカス復帰時に状態を取得（refresh）。
// 2. インストール中やホスト起動待ちなど「状態が変わりつつある」間だけ 1 秒間隔でポーリングする。
// 3. 更新系操作（mutate）の実行中はポーリングを止め、世代番号（generation）で古い応答を捨てる。
const POLL_INTERVAL_MS = 1_000;
// After an install/launch the host app needs a few seconds to say hello; stop
// waiting after a bounded window so a host that never runs does not poll
// forever — the focus/visibility refresh remains as the recovery path.
// インストール/起動の後、ホストアプリが応答（hello）するまで数秒かかる。決して起動しないホストのために
// 永遠にポーリングし続けないよう、一定時間で待つのをやめる。その後はフォーカス/表示切替時の再取得が復旧手段になる。
const HOST_READY_WAIT_MS = 30_000;

// 【補足】インストール処理が進行中であることを示す状態の集合。この間はポーリングを続ける。
export const INSTALLING_STATES: ReadonlySet<DaemonLiveHostInstallState> =
  new Set(['checking', 'downloading', 'verifying', 'installing', 'launching']);

export interface UseLiveVoiceSetupResult {
  supported: boolean;
  status: DaemonLiveSetupStatus | undefined;
  loading: boolean;
  mutating: boolean;
  error: Error | undefined;
  refresh: () => Promise<void>;
  update: (update: DaemonLiveSetupUpdate) => Promise<void>;
  retryInstall: () => Promise<void>;
  launchHost: () => Promise<void>;
}

// 【補足】引数:
// - supported: この環境で Live Voice が使えるか。false なら何も取得しない。
// - active: 画面が表示されているなど、取得が必要な状態か（false の間はポーリングしない）。
// - translate: 呼び出し側の翻訳関数（下のコメント参照）。
export function useLiveVoiceSetup(
  supported: boolean,
  active = true,
  translate?: (key: string) => string,
): UseLiveVoiceSetupResult {
  const workspace = useWorkspace();
  const availability = useDaemonAvailability();
  const availabilityController = useDaemonAvailabilityController();
  // App calls this above the I18nProvider it renders, where the context
  // default is a key passthrough; the caller's own translator must win.
  // App はこのフックを自身が描画する I18nProvider より上で呼ぶ。そこでのコンテキスト既定値は
  // キーをそのまま返すだけなので、呼び出し側が渡した翻訳関数を優先しなければならない。
  const { t: contextT } = useI18n();
  const t = translate ?? contextT;
  const translateRef = useRef(t);
  translateRef.current = t;
  const [status, setStatus] = useState<DaemonLiveSetupStatus>();
  const [loading, setLoading] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [refreshError, setRefreshError] = useState<Error>();
  const [mutationError, setMutationError] = useState<Error>();
  // 【補足】以下の ref 群は非同期処理の競合対策:
  // - mountedRef: アンマウント後に setState しないため。
  // - generationRef: 更新操作やワークスペース切替のたびに増える世代番号。古い操作の結果を捨てる。
  // - pollGenerationRef: 取得（refresh）用の世代番号。進行中の取得結果を無効化するときに増やす。
  // - requestRef: 進行中の取得 Promise。同じ世代の取得要求が重なったら共有する（重複リクエスト防止）。
  // - mutationRef: 実行中の更新操作の世代。undefined なら更新操作は走っていない。
  const mountedRef = useRef(true);
  const generationRef = useRef(0);
  const pollGenerationRef = useRef(0);
  const contextRef = useRef({ client: workspace.client, supported });
  const requestRef = useRef<
    { generation: number; promise: Promise<void> } | undefined
  >(undefined);
  const mutationRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 【補足】セットアップ状況を 1 回取得する。非対応・非アクティブ・デーモン接続不可・更新操作中なら何もしない。
  // 取得後、世代番号が変わっていなければ（途中で無効化されていなければ）結果を state に反映する。
  const refresh = useCallback(async (): Promise<void> => {
    if (
      !supported ||
      !active ||
      (availabilityController &&
        availabilityController.getSnapshot() !== 'available')
    )
      return;
    if (mutationRef.current !== undefined) return;
    const generation = pollGenerationRef.current;
    if (requestRef.current?.generation === generation) {
      return await requestRef.current.promise;
    }
    const request = (async () => {
      setLoading(true);
      try {
        const next = await workspace.client.liveSetupStatus();
        if (mountedRef.current && pollGenerationRef.current === generation) {
          setStatus(next);
          setRefreshError(undefined);
        }
      } catch (cause) {
        if (mountedRef.current && pollGenerationRef.current === generation) {
          setRefreshError(
            isDaemonUnavailableError(cause)
              ? new Error(translateRef.current('daemon.connection.unavailable'))
              : cause instanceof Error
                ? cause
                : new Error(String(cause)),
          );
        }
      } finally {
        if (mountedRef.current && pollGenerationRef.current === generation) {
          setLoading(false);
        }
        if (requestRef.current?.generation === generation) {
          requestRef.current = undefined;
        }
      }
    })();
    requestRef.current = { generation, promise: request };
    return await request;
  }, [supported, active, workspace.client, availabilityController]);

  // 【補足】ワークスペース（client）や対応可否が変わったら、世代を進めて進行中の処理を無効化し、表示状態をリセットする。
  useEffect(() => {
    if (
      contextRef.current.client !== workspace.client ||
      contextRef.current.supported !== supported
    ) {
      contextRef.current = { client: workspace.client, supported };
      generationRef.current += 1;
      pollGenerationRef.current += 1;
      requestRef.current = undefined;
      mutationRef.current = undefined;
    }
    setStatus(undefined);
    setLoading(false);
    setMutating(false);
    setRefreshError(undefined);
    setMutationError(undefined);
  }, [supported, workspace.client]);

  // 【補足】デーモンが利用可能になったら初回取得し、タブが再表示・再フォーカスされたときにも再取得する。
  // 利用不可になったら進行中の取得を無効化する。
  useEffect(() => {
    if (availability !== 'available') {
      pollGenerationRef.current += 1;
      requestRef.current = undefined;
      setLoading(false);
      return;
    }
    if (!supported || !active) return undefined;
    void refresh();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [availability, refresh, supported, active, workspace.client]);

  // 【補足】hostWaiting: 有効化済みかつインストール済みなのに、ホストアプリがまだ ready でない状態。
  // この状態が HOST_READY_WAIT_MS 続いたら hostWaitExpired を立て、ポーリング対象から外す。
  const hostWaiting = Boolean(
    status?.enabled &&
      status.install.state === 'installed' &&
      status.live.requirements?.host !== 'ready',
  );
  const [hostWaitExpired, setHostWaitExpired] = useState(false);
  useEffect(() => {
    if (!hostWaiting) {
      setHostWaitExpired(false);
      return;
    }
    const timer = window.setTimeout(
      () => setHostWaitExpired(true),
      HOST_READY_WAIT_MS,
    );
    return () => window.clearTimeout(timer);
  }, [hostWaiting]);

  // 【補足】statusPending が true の間（未取得・エラー・インストール中・ホスト起動待ち）だけ 1 秒ごとに再取得する。
  // 非表示タブではポーリングを省く。
  const statusPending =
    !status ||
    Boolean(refreshError) ||
    INSTALLING_STATES.has(status.install.state) ||
    (hostWaiting && !hostWaitExpired);
  useEffect(() => {
    if (!supported || !active || !statusPending || availability !== 'available')
      return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [availability, supported, active, statusPending, refresh]);

  // 【補足】更新系操作の共通処理。手順:
  // 1. 同じ世代の操作が既に実行中なら何もしない（二重クリック防止）。
  // 2. 世代を進めて進行中の取得を無効化し、mutating 状態にする。
  // 3. 操作を実行し、デーモンが返した最新状態を反映する。失敗時はエラーを state に入れたうえで再 throw する
  //    （呼び出し元の UI でもエラー処理できるように）。
  const mutate = useCallback(
    async (operation: () => Promise<DaemonLiveSetupStatus>): Promise<void> => {
      const generation = generationRef.current;
      if (mutationRef.current === generation) return;
      generationRef.current += 1;
      pollGenerationRef.current += 1;
      requestRef.current = undefined;
      const mutationGeneration = generationRef.current;
      mutationRef.current = mutationGeneration;
      setLoading(false);
      setMutating(true);
      setMutationError(undefined);
      try {
        const next = await operation();
        if (
          mountedRef.current &&
          generationRef.current === mutationGeneration
        ) {
          setStatus(next);
        }
      } catch (cause) {
        const nextError = isDaemonUnavailableError(cause)
          ? new Error(translateRef.current('daemon.connection.unavailable'))
          : cause instanceof Error
            ? cause
            : new Error(String(cause));
        if (
          mountedRef.current &&
          generationRef.current === mutationGeneration
        ) {
          setMutationError(nextError);
        }
        throw nextError;
      } finally {
        if (mutationRef.current === mutationGeneration) {
          mutationRef.current = undefined;
          if (mountedRef.current) setMutating(false);
        }
      }
    },
    [],
  );

  const update = useCallback(
    async (next: DaemonLiveSetupUpdate) =>
      mutate(() => workspace.client.updateLiveSetup(next)),
    [mutate, workspace.client],
  );
  const retryInstall = useCallback(
    async () => mutate(() => workspace.client.retryLiveHostInstall()),
    [mutate, workspace.client],
  );
  const launchHost = useCallback(
    async () => mutate(() => workspace.client.launchLiveHost()),
    [mutate, workspace.client],
  );

  // 【補足】error はデーモン自体が使えない場合はそれを優先し（認証が必要/接続不可）、
  // 使える場合は更新操作のエラー、次に取得エラーの順で返す。
  return {
    supported,
    status,
    loading,
    mutating,
    error:
      availability === 'available'
        ? (mutationError ?? refreshError)
        : new Error(
            t(
              availability === 'auth-required'
                ? 'daemon.connection.authRequired'
                : 'daemon.connection.unavailable',
            ),
          ),
    refresh,
    update,
    retryInstall,
    launchHost,
  };
}
