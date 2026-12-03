/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { XIcon } from 'lucide-react';
import type { DaemonVoiceMode } from '@qwen-code/sdk';
import {
  useConnection,
  useWorkspace,
  useWorkspaceEventSignals,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../i18n';
import { Button } from '../components/ui/button';
import { useVoiceCapture } from './useVoiceCapture';
import { formatVoiceError } from './voice-error';
import {
  loadVoiceStatus,
  supportsVoiceCapture,
  type VoiceStatusRevision,
  type VoiceWorkspaceTarget,
} from './voice-workspace-target';
import styles from './VoiceButton.module.css';

// 【補足】このファイルの役割: 入力欄（composer）に置くマイクボタン（音声入力 UI）。
// components/ChatEditor.tsx などから描画される。主な流れ:
//   1. 送信先（target）の音声状態をデーモンに問い合わせ（loadVoiceStatus）、有効なときだけ表示する。
//   2. クリック（toggle モード）または押している間（hold モード）で録音を開始し、
//      useVoiceCapture フックが WebSocket で音声をデーモンに流して文字起こしを受け取る。
//   3. 確定した文字列を onInsert で入力欄に挿入する（自動送信はせず、ユーザーが確認してから送る）。
// 録音中は波形と経過時間を表示する「ピル」型ボタン、文字起こし中はスピナー、それ以外はアイコンボタン。

/** Live waveform bar count in the recording pill. （録音中ピルに表示するリアルタイム波形のバー本数） */
const BAR_COUNT = 16;
const NOTICE_TIMEOUT_MS = 2_000;
const HOLD_THRESHOLD_MS = 250;
// 【補足】NOTICE_TIMEOUT_MS: 「音声が検出されませんでした」通知を自動で消すまでの時間。
// HOLD_THRESHOLD_MS: hold モードで、これ以上押し続けた後に離したら録音停止とみなす閾値
// （短いタップは「押して離す」ではなくクリック扱いにして、録音を続ける）。

export interface VoiceButtonProps {
  /** Insert the final transcript into the composer (user reviews, then sends). （確定した文字起こし結果を入力欄に挿入する。ユーザーが確認してから送信する） */
  onInsert: (text: string) => void;
  onActiveChange?: (active: boolean) => void;
  disabled?: boolean;
  target: VoiceWorkspaceTarget | undefined;
  statusRevision?: VoiceStatusRevision;
}
// 【補足】onActiveChange: 録音/接続/文字起こし中かどうかの変化を親に通知する（送信ボタン制御などに使う）。
// target: voice-workspace-target.ts で決めた送信先（undefined なら音声入力不可）。
// statusRevision: ユーザー/ワークスペース設定の版数。変わると音声状態を再取得する。

export interface VoiceButtonHandle {
  /**
   * Finalize an active capture for a send: resolves with the final transcript
   * ('' when idle, empty, failed, or aborted) without inserting it — the
   * caller owns insertion so the text lands in the message being sent.
   *
   * 日本語
   * 送信のために進行中の録音を確定させる。最終的な文字起こし結果で解決する Promise を返す
   * （待機中・空・失敗・中断時は ''）。結果は入力欄に挿入しない。挿入は呼び出し側が担当し、
   * 送信中のメッセージに文字が入るようにする。
   * 【補足】親コンポーネントは ref 経由で flush() を呼ぶ（録音中に Enter で送信したケース）。
   */
  flush: () => Promise<string>;
}

const MicIcon = (): React.JSX.Element => (
  <svg
    width="18"
    height="18"
    viewBox="0 0 24 24"
    aria-hidden="true"
    fill="currentColor"
  >
    <path d="M12 14a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v5a3 3 0 0 0 3 3Z" />
    <path d="M17 11a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2Z" />
  </svg>
);

const StopIcon = (): React.JSX.Element => (
  <svg
    width="13"
    height="13"
    viewBox="0 0 24 24"
    aria-hidden="true"
    fill="currentColor"
  >
    <rect x="6" y="6" width="12" height="12" rx="2" />
  </svg>
);

// 【補足】経過ミリ秒を `m:ss` 形式にする（例: 65000 → '1:05'）。
function formatElapsed(ms: number): string {
  const total = Math.floor(ms / 1000);
  const mm = Math.floor(total / 60);
  const ss = String(total % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

// 【補足】forwardRef で親から ref を受け取り、useImperativeHandle で { flush } だけを公開する
// （Java でいえば、コンポーネントの一部メソッドだけをインターフェースとして外に見せるイメージ）。
export const VoiceButton = forwardRef<VoiceButtonHandle, VoiceButtonProps>(
  function VoiceButton(
    {
      onInsert,
      onActiveChange,
      disabled,
      target,
      statusRevision = { user: 0, workspace: 0 },
    },
    ref,
  ): React.JSX.Element | null {
    const workspace = useWorkspace();
    const connection = useConnection();
    const signals = useWorkspaceEventSignals();
    const { t } = useI18n();
    const features = workspace.capabilities?.features ?? [];
    const captureSupported = supportsVoiceCapture(target, features);
    const settingsVersion =
      target?.sessionId &&
      target.sessionId === connection.sessionId &&
      (!target.cwd || target.cwd === connection.workspaceCwd)
        ? signals?.settingsVersion
        : undefined;
    // 【補足】settingsVersion: 対象セッションが現在接続中のセッションと同じ場合だけ、ワークスペースの
    // 設定変更イベントの版数を使う（別セッションのイベントで無関係に再取得しないため）。
    // localRevision: WebSocket が予期せず閉じたときなどに増やして、音声状態の再取得を強制する。
    // capabilityRefreshFailed: デーモン再起動（close code 1012）後、capabilities の再取得が終わるまで
    // 音声ボタンを無効にしておくフラグ。
    // queryKey: 上記すべてを連結したキー。変わると音声状態の問い合わせをやり直す。
    const [localRevision, setLocalRevision] = useState(0);
    const [capabilityRefreshFailed, setCapabilityRefreshFailed] =
      useState(false);
    const queryKey = useMemo(
      () =>
        target
          ? JSON.stringify([
              target.workspaceKey,
              target.ownerKey,
              settingsVersion ?? null,
              statusRevision.user,
              statusRevision.workspace,
              localRevision,
            ])
          : undefined,
      [
        localRevision,
        settingsVersion,
        statusRevision.user,
        statusRevision.workspace,
        target,
      ],
    );
    const [voiceGate, setVoiceGate] = useState<{
      queryKey: string | undefined;
      enabled: boolean;
      mode: DaemonVoiceMode;
    }>(() => ({
      queryKey,
      enabled: false,
      mode: 'hold',
    }));
    // 【補足】voiceGate: どの queryKey に対する問い合わせ結果か、音声が有効か、モード
    // （'hold' = 押している間だけ録音 / それ以外 = クリックで開始・停止）。
    // 以下の useRef 群は再描画を起こさずに値を保持する可変の箱（Java のフィールドに近い）。
    // generation 系の ref は「古い非同期処理の結果を捨てる」ための世代番号。
    const holdPointerIdRef = useRef<number | null>(null);
    const controlRef = useRef<HTMLButtonElement>(null);
    const holdStartedAtRef = useRef(0);
    const ignoreNextClickRef = useRef(false);
    const targetRef = useRef(target);
    targetRef.current = target;
    const requestGenerationRef = useRef(0);
    const capabilityRefreshGenerationRef = useRef(0);
    const mountedRef = useRef(false);

    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        capabilityRefreshGenerationRef.current += 1;
      };
    }, []);

    // 【補足】queryKey が変わるたびに音声状態をデーモンに問い合わせる。結果が届くまでは無効扱いにし、
    // 世代番号と current フラグで、古い問い合わせの結果が後から届いても反映しないようにする。
    useEffect(() => {
      const generation = ++requestGenerationRef.current;
      const requestTarget = targetRef.current;
      let current = true;
      setVoiceGate({
        queryKey,
        enabled: false,
        mode: 'hold',
      });
      if (
        !requestTarget ||
        !queryKey ||
        !captureSupported ||
        capabilityRefreshFailed
      ) {
        return undefined;
      }

      void loadVoiceStatus(workspace.client, requestTarget)
        .then((voice) => {
          if (current && requestGenerationRef.current === generation) {
            setVoiceGate({
              queryKey,
              enabled: voice.enabled === true,
              mode: voice.mode,
            });
          }
        })
        .catch((error: unknown) => {
          console.warn('[web-shell] Voice status probe failed:', error);
        });

      return () => {
        current = false;
      };
    }, [capabilityRefreshFailed, captureSupported, queryKey, workspace.client]);

    const voiceEnabled =
      captureSupported &&
      !capabilityRefreshFailed &&
      voiceGate.queryKey === queryKey &&
      voiceGate.enabled;
    // Surfaced when a recording finalizes with no transcript (e.g. silence).
    // 録音が文字起こし結果なしで終わったとき（無音など）に表示する。
    const [hasNoSpeech, setHasNoSpeech] = useState(false);
    const noticeMessage = hasNoSpeech ? t('voice.noSpeech') : undefined;
    useEffect(() => {
      if (!hasNoSpeech) return undefined;
      const timer = window.setTimeout(
        () => setHasNoSpeech(false),
        NOTICE_TIMEOUT_MS,
      );
      return () => window.clearTimeout(timer);
    }, [hasNoSpeech]);

    // 【補足】録音・WebSocket 通信の本体は useVoiceCapture フック（voice/useVoiceCapture.ts）。
    // onUnexpectedClose の close code の扱い:
    //   - 1013（Try Again Later、混雑）: 何もしない（エラー表示のみ）。
    //   - それ以外: localRevision を増やして音声状態を再確認する。
    //   - 1012（Service Restart、デーモン側の構成変更や再起動）: さらに capabilities を再取得し、
    //     完了するまで capabilityRefreshFailed=true でボタンを隠す。再取得中に対象が変わっていたら
    //     結果を捨てる。
    const {
      status,
      interimText,
      audioLevel,
      errorMessage,
      start,
      stop,
      abort,
      flush,
    } = useVoiceCapture({
      baseUrl: workspace.baseUrl,
      token: workspace.token,
      target: target
        ? { ownerKey: target.ownerKey, streamPath: target.streamPath }
        : undefined,
      onFinal: (text) => {
        const trimmed = text.trim();
        if (trimmed) {
          setHasNoSpeech(false);
          onInsert(trimmed);
        } else {
          setHasNoSpeech(true);
        }
      },
      onUnexpectedClose: ({ code }) => {
        if (code === 1013) return;
        setLocalRevision((revision) => revision + 1);
        if (code !== 1012) return;
        const refreshOwnerKey = targetRef.current?.ownerKey;
        const refreshGeneration = ++capabilityRefreshGenerationRef.current;
        setCapabilityRefreshFailed(true);
        const settleRefresh = () => {
          if (
            !mountedRef.current ||
            capabilityRefreshGenerationRef.current !== refreshGeneration ||
            targetRef.current?.ownerKey !== refreshOwnerKey
          ) {
            return;
          }
          setCapabilityRefreshFailed(false);
          setLocalRevision((revision) => revision + 1);
        };
        try {
          const refresh = workspace.refreshCapabilities?.();
          if (refresh) {
            void refresh.then(settleRefresh, settleRefresh);
          } else {
            settleRefresh();
          }
        } catch {
          settleRefresh();
        }
      },
    });

    const isActive =
      status === 'connecting' ||
      status === 'recording' ||
      status === 'transcribing';

    useImperativeHandle(
      ref,
      () => ({
        flush: async () => {
          const ownerKey = targetRef.current?.ownerKey;
          const generation = capabilityRefreshGenerationRef.current;
          const text = await flush();
          // A send that finalizes an empty transcript must still surface the
          // no-speech notice — the suppressed onFinal would have shown it.
          // Skip the write when the app tore the capture down mid-flush
          // (owner switch, unmount): abort() also settles with '', but the
          // notice would land on a session that never had the capture.
          //
          // 日本語
          // 送信時に確定した文字起こしが空なら、それでも「音声なし」通知を出す必要がある
          // （送信経由では onFinal が抑制されるため、本来 onFinal が出すはずの通知を代わりに出す）。
          // ただし flush の途中でアプリが録音を破棄した場合（所有者の切り替え・アンマウント）は書き込まない。
          // abort() も '' で解決するが、その場合の通知は録音していなかったセッションに表示されてしまう。
          if (
            isActive &&
            !text.trim() &&
            mountedRef.current &&
            capabilityRefreshGenerationRef.current === generation &&
            targetRef.current?.ownerKey === ownerKey
          ) {
            setHasNoSpeech(true);
          }
          return text;
        },
      }),
      [flush, isActive],
    );
    const isRecording = status === 'recording';

    // 【補足】アクティブ状態の変化を親へ通知し、アンマウント時には必ず false を通知する。
    useEffect(() => {
      onActiveChange?.(isActive);
    }, [isActive, onActiveChange]);

    useEffect(
      () => () => {
        onActiveChange?.(false);
      },
      [onActiveChange],
    );

    // Rolling waveform history, fed by the live RMS meter while recording.
    // 録音中にリアルタイムの RMS 音量から供給される、流れていく波形の履歴。
    const [levels, setLevels] = useState<number[]>(() =>
      new Array(BAR_COUNT).fill(0),
    );
    useEffect(() => {
      if (!isRecording) {
        setLevels(new Array(BAR_COUNT).fill(0));
        return;
      }
      // Amplify the raw RMS for a livelier meter, clamped to [0, 1].
      // メーターを生き生きと見せるため生の RMS を増幅し、[0, 1] に収める。
      setLevels((prev) => [...prev.slice(1), Math.min(1, audioLevel * 8)]);
    }, [audioLevel, isRecording]);

    // Elapsed timer, reset on each recording session.
    // 経過時間タイマー。録音のたびにリセットする。
    const [elapsedMs, setElapsedMs] = useState(0);
    useEffect(() => {
      if (!isRecording) {
        setElapsedMs(0);
        return;
      }
      const startedAt = performance.now();
      const id = setInterval(
        () => setElapsedMs(performance.now() - startedAt),
        200,
      );
      return () => clearInterval(id);
    }, [isRecording]);

    // 【補足】音声が無効になった（設定変更・対象切り替え等）のに録音中なら即中断する。
    // useLayoutEffect は描画確定前に同期実行されるので、無効なのに録音が続く瞬間を作らない。
    useLayoutEffect(() => {
      if (
        !voiceEnabled &&
        (status === 'recording' ||
          status === 'connecting' ||
          status === 'transcribing')
      ) {
        abort();
      }
    }, [abort, status, voiceEnabled]);

    // 【補足】送信先の所有者（ワークスペース+セッション）が変わったら、前の対象に紐づく通知や
    // 再取得待ちの状態をリセットし、進行中の capabilities 再取得の結果も無効化する。
    const previousOwnerRef = useRef(target?.ownerKey);
    useLayoutEffect(() => {
      if (previousOwnerRef.current === target?.ownerKey) return;
      previousOwnerRef.current = target?.ownerKey;
      capabilityRefreshGenerationRef.current += 1;
      setHasNoSpeech(false);
      setCapabilityRefreshFailed(false);
    }, [target?.ownerKey]);

    if (!voiceEnabled) return null;

    const isConnecting = status === 'connecting';
    const isTranscribing = status === 'transcribing';
    const isError = status === 'error';
    const localizedError = isError
      ? formatVoiceError(errorMessage, t)
      : undefined;
    const isNotice = Boolean(noticeMessage) && !isError;
    // Stopping/aborting an in-progress capture must stay available even when the
    // composer is disabled (e.g. mid-turn) — only starting a new one is blocked.
    // 進行中の録音の停止・中断は、入力欄が無効なとき（例: ターン実行中）でも可能でなければならない。
    // 禁止するのは新しい録音の開始だけ。
    const canCancel = isRecording || isConnecting;

    // 【補足】クリック処理。hold モードでは録音開始は pointerdown が担当するので、マウス/タッチ由来の
    // クリック（event.detail !== 0）は基本無視する。ただし短いタップで録音中になった場合のクリックは
    // 停止操作として扱う。event.detail === 0 はキーボード（Enter/Space）による操作なので常に処理する。
    const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
      if (voiceGate.mode === 'hold') {
        const ignore = event.detail !== 0 && ignoreNextClickRef.current;
        ignoreNextClickRef.current = false;
        if (ignore || (event.detail !== 0 && !isRecording && !isConnecting)) {
          return;
        }
      }
      if (isRecording) {
        stop();
      } else if (isConnecting) {
        abort();
      } else if (!disabled) {
        setHasNoSpeech(false);
        start();
      }
    };

    // 【補足】hold モード: 左ボタン（またはタッチ）を押した瞬間に録音開始し、ポインターをキャプチャして
    // ボタン外で離しても pointerup を受け取れるようにする。直後に来る click は無視させる。
    const handlePointerDown = (
      event: React.PointerEvent<HTMLButtonElement>,
    ) => {
      if (voiceGate.mode === 'hold' && holdPointerIdRef.current === null) {
        ignoreNextClickRef.current = false;
      }
      if (
        voiceGate.mode !== 'hold' ||
        event.button !== 0 ||
        disabled ||
        isConnecting ||
        isRecording
      ) {
        return;
      }
      event.preventDefault();
      holdPointerIdRef.current = event.pointerId;
      holdStartedAtRef.current = event.timeStamp;
      ignoreNextClickRef.current = true;
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Pointer capture is best-effort; release on the button still works.
        // ポインターキャプチャはできればよい程度のもの。失敗してもボタン上で離せば動作する。
      }
      setHasNoSpeech(false);
      start();
    };

    // 【補足】hold モードで HOLD_THRESHOLD_MS 以上押してから離したら録音を停止（確定）する。
    // それより短いタップなら録音は続き、次のクリックで停止する。
    const handlePointerUp = (event: React.PointerEvent<HTMLButtonElement>) => {
      if (
        voiceGate.mode !== 'hold' ||
        holdPointerIdRef.current !== event.pointerId
      ) {
        return;
      }
      holdPointerIdRef.current = null;
      if (
        event.timeStamp - holdStartedAtRef.current >= HOLD_THRESHOLD_MS &&
        (isConnecting || isRecording)
      ) {
        stop();
      }
    };

    // 【補足】OS やブラウザがポインター操作を取り消した（スクロール開始など）場合は録音を中断する。
    const handlePointerCancel = (
      event: React.PointerEvent<HTMLButtonElement>,
    ) => {
      if (
        voiceGate.mode !== 'hold' ||
        holdPointerIdRef.current !== event.pointerId
      ) {
        return;
      }
      holdPointerIdRef.current = null;
      ignoreNextClickRef.current = false;
      abort();
    };

    const label = isRecording
      ? t('voice.stopDictation')
      : isTranscribing
        ? t('voice.transcribing')
        : isConnecting
          ? t('voice.starting')
          : isError
            ? t('voice.errorRetry', { message: localizedError ?? '' })
            : isNotice
              ? t('voice.noSpeechRetry')
              : t('voice.startDictation');

    let control: React.JSX.Element;
    if (isRecording) {
      control = (
        <button
          ref={controlRef}
          type="button"
          className={styles.pill}
          onClick={handleClick}
          onPointerDown={handlePointerDown}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          aria-label={label}
          title={label}
        >
          <span className={styles.recDot} aria-hidden="true" />
          <span
            className={styles.wave}
            data-web-shell-voice-waveform
            aria-hidden="true"
          >
            {levels.map((lvl, i) => (
              <span
                key={i}
                className={styles.bar}
                style={{ height: `${2 + Math.round(lvl * 14)}px` }}
              />
            ))}
          </span>
          <span className={styles.time}>{formatElapsed(elapsedMs)}</span>
          <span className={styles.stop} aria-hidden="true">
            <StopIcon />
          </span>
        </button>
      );
    } else if (isTranscribing) {
      control = (
        <span
          className={`${styles.pill} ${styles.transcribing}`}
          role="status"
          aria-label={label}
        >
          <span className={styles.spinner} aria-hidden="true" />
          <span className={styles.time}>…</span>
        </span>
      );
    } else {
      // idle / connecting / error / notice → icon button
      // 待機・接続中・エラー・通知の各状態 → アイコンボタンを表示
      const iconClass = [
        styles.iconBtn,
        isError ? styles.error : '',
        isConnecting ? styles.connecting : '',
      ]
        .filter(Boolean)
        .join(' ');
      control = (
        <button
          ref={controlRef}
          type="button"
          className={iconClass}
          onClick={handleClick}
          onPointerDown={handlePointerDown}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          disabled={Boolean(disabled) && !canCancel}
          aria-label={label}
          title={localizedError ?? noticeMessage ?? label}
        >
          <MicIcon />
        </button>
      );
    }

    // 【補足】ボタン横の吹き出しに、録音中の途中経過テキスト（interim）・エラー・通知のいずれかを出す。
    // エラー/通知には閉じるボタンが付き、エラーを閉じると abort() で状態を待機に戻す。
    const showInterim = (isRecording && interimText) || isError || isNotice;

    return (
      <span className={styles.root}>
        {control}
        {showInterim && (
          <span
            className={`${styles.interim}${isError ? ` ${styles.error}` : ''}${isError || isNotice ? ` ${styles.feedback}` : ''}`}
          >
            <span role="status" aria-live="polite">
              {isError
                ? localizedError
                : isNotice
                  ? noticeMessage
                  : interimText}
            </span>
            {(isError || isNotice) && (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className={styles.dismiss}
                aria-label={t('voice.dismissFeedback')}
                title={t('voice.dismissFeedback')}
                onClick={() => {
                  setHasNoSpeech(false);
                  if (isError) abort();
                  controlRef.current?.focus();
                }}
              >
                <XIcon aria-hidden="true" />
              </Button>
            )}
          </span>
        )}
      </span>
    );
  },
);
