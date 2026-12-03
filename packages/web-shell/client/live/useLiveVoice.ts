/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { DaemonLiveMuteUpdate, DaemonLiveStatus } from '@qwen-code/sdk';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  useDaemonAvailability,
  useDaemonAvailabilityController,
} from '../daemon/availability-context.js';
import { isDaemonUnavailableError } from '../daemon/availability.js';
import { useI18n } from '../i18n';
import { useSessionCatalogController } from '../session-catalog/session-catalog-hooks';
import {
  useLiveBrowserHost,
  type UseLiveBrowserHostResult,
} from './useLiveBrowserHost';
import { getLivePresence, setLivePresence } from './live-presence';

// 【補足】このファイルの役割: Live Voice（リアルタイム音声会話）の通話状態を管理する React カスタムフック。
// - 呼び出し元: live/LiveVoiceButton.tsx（通話ボタンとダイアログ）。
// - デーモン API: workspace.client.liveStatus() / startLive() / stopLive() / setLiveMute()。
// - 状態の入手経路は 2 つ: (1) 1 秒ごとのポーリング、(2) ブラウザをホストにしている場合の
//   WebSocket からのプッシュ（live/useLiveBrowserHost.ts の onStatus）。プッシュのほうが速い。
// - 通話中かどうかは live/live-presence.ts のストアにも公開し、サイドバーが通話中表示に使う。
// - 「Host」は音声の入出力を担う側のこと。macOS ネイティブアプリ（Qwen Live Host）か、このブラウザページ自身のどちらか。

// A native macOS Host can attach (`/live/host`).
// ネイティブの macOS ホストが接続できる（`/live/host`）ことを示すデーモンの機能（feature）名。
const LIVE_NATIVE_FEATURE = 'realtime_voice';
// This page may itself be the audio endpoint (`/live/web`), on any platform.
// どのプラットフォームでも、このページ自身が音声エンドポイントになれる（`/live/web`）ことを示す機能名。
const LIVE_BROWSER_FEATURE = 'realtime_voice_web';
const POLL_INTERVAL_MS = 1_000;

export interface UseLiveVoiceResult {
  /** Either kind of Host is available on this daemon. （このデーモンでいずれかの種類のホストが使える） */
  supported: boolean;
  nativeSupported: boolean;
  browserSupported: boolean;
  /** This page as the audio endpoint; idle until the user connects it. （このページを音声エンドポイントとして使うための状態。ユーザーが接続するまでは待機状態） */
  browserHost: UseLiveBrowserHostResult;
  status: DaemonLiveStatus | undefined;
  loading: boolean;
  mutating: boolean;
  refresh: () => Promise<void>;
  begin: () => void;
  cancelPending: () => void;
  start: (mode?: 'resume' | 'new') => Promise<void>;
  stop: () => Promise<void>;
  setMute: (update: DaemonLiveMuteUpdate) => Promise<void>;
}

// 【補足】エラー時に表示用の「利用不可」状態オブジェクトを作る。UI はエラーも通常の状態と同じ形で扱える。
function unavailableStatus(message: string): DaemonLiveStatus {
  return {
    v: 1,
    available: false,
    state: 'error',
    shortcut: '',
    message,
  };
}

export function useLiveVoice(): UseLiveVoiceResult {
  const workspace = useWorkspace();
  const availability = useDaemonAvailability();
  const availabilityController = useDaemonAvailabilityController();
  const { t } = useI18n();
  const translateRef = useRef(t);
  translateRef.current = t;
  const sessionCatalog = useSessionCatalogController(workspace.client);
  const features = workspace.capabilities?.features ?? [];
  const nativeSupported = features.includes(LIVE_NATIVE_FEATURE);
  const browserSupported = features.includes(LIVE_BROWSER_FEATURE);
  const supported = nativeSupported || browserSupported;
  const [status, setStatus] = useState<DaemonLiveStatus>();
  const [loading, setLoading] = useState(false);
  const [mutating, setMutating] = useState(false);
  const mountedRef = useRef(true);
  const generationRef = useRef(0);
  // Polls and pushes share a validity counter of their own: a push must
  // retire an older in-flight poll without invalidating a mutation, whose
  // identity is generationRef/mutationRef.
  // ポーリングとプッシュは専用の有効性カウンタを共有する。プッシュは進行中の古いポーリングを無効化する必要があるが、
  // 更新操作（mutation）まで無効化してはならない。mutation の識別は generationRef/mutationRef で行う。
  const pollGenerationRef = useRef(0);
  const contextRef = useRef({ client: workspace.client, supported });
  const requestRef = useRef<Promise<void> | undefined>(undefined);
  const mutationRef = useRef<number | undefined>(undefined);
  const discoveredSessionRef = useRef<
    | {
        client: typeof workspace.client;
        sessionId: string;
      }
    | undefined
  >(undefined);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    if (
      !supported ||
      (availabilityController &&
        availabilityController.getSnapshot() !== 'available')
    )
      return;
    // A mutation in flight delivers its own status; polling now would race it.
    // 実行中の更新操作は自分で最新状態を返すので、今ポーリングするとそれと競合してしまう。
    if (mutationRef.current !== undefined) return;
    // Dedupe on the in-flight request itself. The poll generation cannot key
    // this: every push bumps it (to retire stale answers), so under a chatty
    // Host each interval would stack another identical liveStatus request.
    // 重複排除は進行中のリクエストそのものをキーにする。ポーリング世代はキーにできない。プッシュのたびに
    // （古い応答を捨てるため）世代が進むので、プッシュが頻繁なホストだと、間隔ごとに同じ liveStatus
    // リクエストが積み重なってしまうから。
    if (requestRef.current) return await requestRef.current;
    const generation = pollGenerationRef.current;
    // Not an IIFE: a self-referencing one fails `tsc` definite assignment
    // (TS2454), since the `finally` below names `request` mid-initializer.
    // 即時実行関数（IIFE）にしない理由: 自分自身を参照する IIFE だと、下の `finally` が初期化途中の
    // `request` を参照するため、`tsc` の確定代入チェック（TS2454）に失敗する。
    const run = async (): Promise<void> => {
      setLoading(true);
      try {
        const next = await workspace.client.liveStatus();
        if (mountedRef.current && pollGenerationRef.current === generation) {
          setStatus(next);
        }
      } catch (error) {
        if (mountedRef.current && pollGenerationRef.current === generation) {
          setStatus(
            unavailableStatus(
              isDaemonUnavailableError(error)
                ? translateRef.current('daemon.connection.unavailable')
                : error instanceof Error
                  ? error.message
                  : String(error),
            ),
          );
        }
      } finally {
        if (mountedRef.current && pollGenerationRef.current === generation) {
          setLoading(false);
        }
        if (requestRef.current === request) {
          requestRef.current = undefined;
        }
      }
    };
    const request = run();
    requestRef.current = request;
    return await request;
  }, [supported, workspace.client, availabilityController]);

  useEffect(() => {
    if (
      contextRef.current.client !== workspace.client ||
      contextRef.current.supported !== supported
    ) {
      contextRef.current = { client: workspace.client, supported };
      generationRef.current += 1;
      pollGenerationRef.current += 1;
      mutationRef.current = undefined;
      // A request still pending on the replaced client must not absorb the
      // first refresh against the new one.
      // 置き換え前のクライアントでまだ保留中のリクエストが、新しいクライアントへの最初の refresh を
      // 吸収（重複排除で横取り）してはならない。
      requestRef.current = undefined;
    }
    setStatus(undefined);
    setLoading(false);
    setMutating(false);
  }, [supported, workspace.client]);

  useEffect(() => {
    if (availability !== 'available') {
      pollGenerationRef.current += 1;
      requestRef.current = undefined;
      setLoading(false);
      // A torn-down call must stop advertising itself: nothing else clears a
      // published 'listening' presence while the outage keeps every poll
      // parked, and the sidebar would keep offering a call that is gone.
      // 切断された通話は通話中の表示をやめなければならない。接続断の間はポーリングが全て止まるので、
      // 公開済みの 'listening' 在席状態を消すものが他に無く、サイドバーが存在しない通話を表示し続けてしまう。
      setLivePresence(workspace.client, undefined);
      return;
    }
    if (!supported) return undefined;
    // 【補足】初回取得、表示中のみ 1 秒ごとのポーリング、タブ再表示/フォーカス時の即時再取得を設定する。
    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, POLL_INTERVAL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [availability, refresh, supported, workspace.client]);

  // 【補足】通話開始/終了/ミュートなどの更新操作の共通処理。同時に 1 つだけ実行し、
  // 結果（またはエラーを unavailableStatus に変換したもの）を status に反映する。
  const mutate = useCallback(
    async (operation: () => Promise<DaemonLiveStatus>): Promise<void> => {
      if (mutationRef.current !== undefined) return;
      generationRef.current += 1;
      const mutationGeneration = generationRef.current;
      mutationRef.current = mutationGeneration;
      // A poll answered now predates the mutation's own outcome.
      // 今応答したポーリングは、更新操作自身の結果より古い情報なので無効化する。
      pollGenerationRef.current += 1;
      setLoading(false);
      setMutating(true);
      try {
        const next = await operation();
        if (
          mountedRef.current &&
          generationRef.current === mutationGeneration
        ) {
          setStatus(next);
        }
      } catch (error) {
        if (
          mountedRef.current &&
          generationRef.current === mutationGeneration
        ) {
          setStatus(
            unavailableStatus(
              isDaemonUnavailableError(error)
                ? translateRef.current('daemon.connection.unavailable')
                : error instanceof Error
                  ? error.message
                  : String(error),
            ),
          );
        }
      } finally {
        if (mutationRef.current === mutationGeneration) {
          mutationRef.current = undefined;
          if (mountedRef.current) setMutating(false);
        }
      }
    },
    [],
  );

  const start = useCallback(
    async (mode: 'resume' | 'new' = 'resume') =>
      mutate(() => workspace.client.startLive(mode)),
    [mutate, workspace.client],
  );
  const stop = useCallback(
    async () => mutate(() => workspace.client.stopLive()),
    [mutate, workspace.client],
  );
  const setMute = useCallback(
    async (update: DaemonLiveMuteUpdate) =>
      mutate(() => workspace.client.setLiveMute(update)),
    [mutate, workspace.client],
  );

  // 【補足】begin: ユーザーが通話を始めようとした時点で 'connecting' を公開し、サイドバーに即座に反映する。
  // cancelPending: 開始をやめた場合、まだ 'connecting' のままならそれを取り消す。
  const begin = useCallback(() => {
    if (!getLivePresence(workspace.client)) {
      setLivePresence(workspace.client, { state: 'connecting' });
    }
  }, [workspace.client]);
  const cancelPending = useCallback(() => {
    if (getLivePresence(workspace.client)?.state === 'connecting') {
      setLivePresence(workspace.client, undefined);
    }
  }, [workspace.client]);

  // 【補足】デーモンの通話状態を在席状態（live-presence）に同期する。
  // - 通話中の状態（starting〜stopping）なら公開する。
  // - エラー、ホスト不在/切断以外の理由での利用不可、または idle（ただし開始操作中の 'connecting' は除く）なら消す。
  // ホスト不在/切断時に消さないのは、ホスト再接続までの一時的な状態だから【推測】。
  useEffect(() => {
    if (!status) return;
    if (
      ['starting', 'listening', 'thinking', 'speaking', 'stopping'].includes(
        status.state,
      )
    ) {
      setLivePresence(workspace.client, {
        callId: status.callId,
        state: status.state,
        coordinator: status.coordinator,
      });
    } else if (
      status.state === 'error' ||
      (status.state === 'unavailable' &&
        status.blocker !== 'host_missing' &&
        status.blocker !== 'host_disconnected') ||
      (status.state === 'idle' &&
        getLivePresence(workspace.client)?.state !== 'connecting')
    ) {
      setLivePresence(workspace.client, undefined);
    }
  }, [status, workspace.client]);

  // 【補足】通話を取りまとめる coordinator セッションが新たに見つかったら、セッション一覧（session catalog）に
  // 登録し、ワークスペースの機能情報も再取得する。同じセッションを何度も登録しないよう ref で記憶する。
  useEffect(() => {
    const coordinator = status?.coordinator;
    if (!coordinator) return;
    if (
      discoveredSessionRef.current?.client === workspace.client &&
      discoveredSessionRef.current.sessionId === coordinator.sessionId
    ) {
      return;
    }
    discoveredSessionRef.current = {
      client: workspace.client,
      sessionId: coordinator.sessionId,
    };
    sessionCatalog.sessionCreated(
      coordinator.workspaceCwd,
      coordinator.sessionId,
    );
    void workspace.refreshCapabilities?.().catch((error: unknown) => {
      console.warn('[live] failed to refresh conversation workspace:', error);
      discoveredSessionRef.current = undefined;
    });
  }, [sessionCatalog, status?.coordinator, workspace]);

  const pushStatus = useCallback((next: DaemonLiveStatus) => {
    if (!mountedRef.current) return;
    // A poll already in flight was answered before this push, so it is older
    // however late it lands. Bumping the poll generation makes it a no-op
    // instead of letting it overwrite the fresher status for up to a poll
    // interval. The mutation identity is untouched: the daemon pushes
    // host.state before the mutation's HTTP response finishes, and the push
    // must not discard that mutation's own result or error.
    // 進行中のポーリングはこのプッシュより前に応答が作られたものなので、いつ届いてもこちらより古い。
    // ポーリング世代を進めてそれを無効化し、最大 1 ポーリング間隔のあいだ新しい状態が上書きされるのを防ぐ。
    // 更新操作の識別子には触れない。デーモンは更新操作の HTTP 応答が終わる前に host.state をプッシュしてくるので、
    // プッシュがその更新操作自身の結果やエラーを捨ててはならないから。
    pollGenerationRef.current += 1;
    setLoading(false);
    setStatus(next);
  }, []);

  // The daemon pushes status over the Host socket; it beats the 1 s poll.
  // デーモンはホスト用ソケット経由で状態をプッシュしてくる。1 秒ポーリングより速い。
  const browserHost = useLiveBrowserHost({
    baseUrl: workspace.baseUrl,
    token: workspace.token,
    onStatus: pushStatus,
  });

  // 【補足】ブラウザホストの接続が閉じたのに 'connecting' 表示が残っていたら消す（接続失敗時の後始末）。
  useEffect(() => {
    if (
      browserHost.closeReason &&
      getLivePresence(workspace.client)?.state === 'connecting'
    ) {
      setLivePresence(workspace.client, undefined);
    }
  }, [browserHost.closeReason, workspace.client]);

  return {
    supported,
    nativeSupported,
    browserSupported,
    browserHost,
    status:
      availability === 'available'
        ? status
        : unavailableStatus(
            t(
              availability === 'auth-required'
                ? 'daemon.connection.authRequired'
                : 'daemon.connection.unavailable',
            ),
          ),
    loading,
    mutating,
    refresh,
    begin,
    cancelPending,
    start,
    stop,
    setMute,
  };
}
