/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef } from 'react';
import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { useTheme } from '../../themeContext';
import { getDaemonToken } from '../../config/daemon';
import { useI18n } from '../../i18n';
import { findDaemonAvailability } from '../../daemon/availability.js';
import { useDaemonAvailabilityController } from '../../daemon/availability-context.js';
import {
  CONTROL_FRAME_PREFIX,
  NON_RETRYABLE_CLOSE_CODES,
  RECONNECT_INITIAL_MS,
  RECONNECT_MAX_MS,
  WS_AUTH_SUBPROTOCOL,
  WS_BEARER_SUBPROTOCOL_PREFIX,
  xtermTheme,
} from './terminal-protocol';
import { useTerminalRuntime } from './use-terminal-runtime';

// 【補足】このファイルの役割: Web Shell のターミナルパネル（ブラウザ上の端末）。xterm.js で画面を描き、
// デーモンの `/terminal` WebSocket を通してデーモン側の PTY（疑似端末、pseudo terminal）と入出力をやり取りする。
// 主な呼び出し元: components/artifacts/ArtifactPanel.tsx（端末タブ）。App.tsx は端末タブを閉じるときに
// releaseWebTerminal() / releaseDetachedWebTerminal() を呼び、デーモン側の PTY を解放させる。
// プロトコル概要（定数は ./terminal-protocol.ts）:
// - バイナリフレーム: 端末の入出力バイト列（UTF-8）
// - 先頭が NUL（CONTROL_FRAME_PREFIX）のテキストフレーム: JSON の制御メッセージ
//   クライアント → デーモン: resize（桁数・行数）、release（PTY を終了させる）
//   デーモン → クライアント: snapshot（直後のバイナリが過去出力のスナップショットであることの予告）、exit、error
// - 切断時は NON_RETRYABLE_CLOSE_CODES 以外なら指数バックオフで再接続し、同じ terminalId で PTY に再接続する。

interface TerminalPanelProps {
  /** Stable id shared with the backend PTY session; reconnects reuse it. （バックエンドの PTY セッションと共有する安定 ID。再接続時も同じ ID を使う） */
  terminalId: string;
  cwd?: string;
  active?: boolean;
  enabled?: boolean;
}

// 【補足】terminalId → 「その端末を解放する関数」の対応表（モジュール全体で共有）。マウント中の
// TerminalPanel が登録し、App.tsx などコンポーネント外から releaseWebTerminal(id) で解放を要求できる。
const releaseCallbacks = new Map<string, () => void>();

export function releaseWebTerminal(terminalId: string): void {
  releaseCallbacks.get(terminalId)?.();
}

// 【補足】画面に表示されていない（パネルがマウントされていない）端末を解放する。一時的な WebSocket を
// 開いて release 制御メッセージを送るだけの接続を行う。
export function releaseDetachedWebTerminal(
  baseUrl: string,
  terminalId: string,
  cwd?: string,
): void {
  releaseTerminal(
    baseUrl,
    terminalId,
    cwd,
    findDaemonAvailability(baseUrl, getDaemonToken()),
    wsProtocols(),
  );
}

// 【補足】release 専用の WebSocket 接続（URL に release=1）。デーモンが利用不可なら復帰を待ってから接続し、
// 失敗時は最大 3 回まで再試行する。クローズコード 4004（デーモン側 packages/cli/src/serve/routes/terminal.ts の
// 'Terminal released'）なら解放済みなので再試行しない。
function releaseTerminal(
  baseUrl: string,
  terminalId: string,
  cwd: string | undefined,
  availability: ReturnType<typeof findDaemonAvailability>,
  protocols: string[],
): void {
  let attempts = 0;
  function connect() {
    if (availability && availability.getSnapshot() !== 'available') {
      void availability
        .waitUntilAvailable()
        .then(connect)
        .catch(() => {});
      return;
    }
    attempts += 1;
    const ws = new WebSocket(
      buildWsUrl(baseUrl, terminalId, cwd, true),
      protocols,
    );
    ws.onopen = () => {
      ws.send(CONTROL_FRAME_PREFIX + JSON.stringify({ type: 'release' }));
    };
    ws.onerror = () => ws.close();
    ws.onclose = async (event) => {
      if (event.code === 4004 || attempts >= 3) return;
      if (availability) await availability.check();
      setTimeout(connect, RECONNECT_INITIAL_MS);
    };
  }
  connect();
}

// Browsers cannot set Authorization on a WebSocket. The daemon decodes this
// bearer subprotocol during the upgrade; keep the prefix in sync with it
// (see packages/cli/src/serve/acp-http/index.ts).
// ブラウザは WebSocket に Authorization ヘッダーを設定できない。デーモンはアップグレード
// （HTTP → WebSocket 切り替え）時にこの bearer サブプロトコルをデコードする。プレフィックスは
// デーモン側と同期させておくこと（packages/cli/src/serve/acp-http/index.ts を参照）。
// 【補足】トークンを UTF-8 バイト列 → base64 → URL セーフな base64url（+→-、/→_、末尾 = を削除）に
// 変換する。サブプロトコル名に使えない文字を避けるため。
function bearerSubprotocol(token: string): string {
  const bytes = new TextEncoder().encode(token);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  const b64 = btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `${WS_BEARER_SUBPROTOCOL_PREFIX}${b64}`;
}

function wsProtocols(): string[] {
  const token = getDaemonToken();
  return token ? [WS_AUTH_SUBPROTOCOL, bearerSubprotocol(token)] : [];
}

// 【補足】デーモンのベース URL から `ws(s)://<host>/<path>/terminal?terminalId=...&replay=1[&cwd=...][&release=1]`
// を組み立てる。replay=1 は再接続時に過去の出力を再送してもらうための指定。
function buildWsUrl(
  baseUrl: string,
  terminalId: string,
  cwd: string | undefined,
  release = false,
): string {
  const base = new URL(baseUrl);
  const url = new URL(
    'terminal',
    `${base.origin}${base.pathname.replace(/\/?$/, '/')}`,
  );
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('terminalId', terminalId);
  url.searchParams.set('replay', '1');
  if (cwd) url.searchParams.set('cwd', cwd);
  if (release) url.searchParams.set('release', '1');
  return url.toString();
}

// 【補足】props: terminalId（PTY の ID）、cwd（端末を開く作業ディレクトリ）、active（表示中のタブか。
// 非表示中はキー入力を送らない）、enabled（false なら xterm.js を読み込まない）。
export function TerminalPanel({
  terminalId,
  cwd,
  active = true,
  enabled = true,
}: TerminalPanelProps) {
  const theme = useTheme();
  const { baseUrl } = useWorkspace();
  const { t } = useI18n();
  const availability = useDaemonAvailabilityController();
  const runtime = useTerminalRuntime(enabled);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;

  // Follow web-shell theme switches without rebuilding the terminal or
  // dropping the WebSocket connection.
  // Web Shell のテーマ切り替えに、端末の再構築や WebSocket 接続の切断をせずに追従する。
  useEffect(() => {
    const term = termRef.current;
    if (term) term.options.theme = xtermTheme(theme);
  }, [theme]);

  // 【補足】メインの effect: xterm.js の読み込みが完了したら端末を作り、WebSocket に接続する。
  // 依存は [enabled, runtime, availability] のみ（cwd・baseUrl の変化では作り直さない設計）。
  // 読み込み前・失敗時は、パネル外からの解放要求に備えて「切り離し状態の解放」関数だけを登録する。
  useEffect(() => {
    if (!runtime || runtime === 'failed') {
      const release = () =>
        releaseDetachedWebTerminal(baseUrl, terminalId, cwd);
      releaseCallbacks.set(terminalId, release);
      return () => {
        if (releaseCallbacks.get(terminalId) === release) {
          releaseCallbacks.delete(terminalId);
        }
      };
    }
    if (!containerRef.current) return;
    const { Terminal, FitAddon } = runtime;

    // 【補足】xterm.js の Terminal を生成して独立した div に open する。
    // registerCsiHandler({ final: 'c' }) は Primary DA（Device Attributes、`ESC [ c`）問い合わせへの処理。
    // ハンドラーが true を返すと「処理済み」となり xterm 自身は応答しない。デーモン側が DA に応答する
    // （handlesPrimaryDa=true）場合に二重応答を防ぐため。
    function createTerminal(handlesPrimaryDa = false) {
      const term = new Terminal({
        allowProposedApi: true,
        cursorBlink: true,
        fontSize: 13,
        fontFamily: 'Menlo, Monaco, "Courier New", monospace',
        theme: termRef.current?.options.theme ?? xtermTheme(theme),
      });
      const fit = new FitAddon();
      const host = document.createElement('div');
      host.style.height = '100%';
      term.loadAddon(fit);
      term.parser.registerCsiHandler({ final: 'c' }, () => handlesPrimaryDa);
      term.open(host);
      return { term, fit, host };
    }

    let { term, fit, host } = createTerminal();
    containerRef.current.replaceChildren(host);
    termRef.current = term;
    fitRef.current = fit;

    const sendCurrentResize = () => {
      const ws = wsRef.current;
      if (ws?.readyState !== WebSocket.OPEN) return;
      ws.send(
        CONTROL_FRAME_PREFIX +
          JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }),
      );
    };

    // 【補足】レイアウト確定後（次の描画フレーム）にコンテナへサイズを合わせ、PTY に桁数・行数を通知する。
    // 失敗したら 1 フレーム後にもう一度だけ試す。
    requestAnimationFrame(() => {
      try {
        fit.fit();
        sendCurrentResize();
      } catch {
        requestAnimationFrame(() => {
          if (termRef.current !== term) return;
          try {
            fit.fit();
            sendCurrentResize();
          } catch {
            // The panel may have been removed before the retry.
            // 再試行の前にパネルが削除されている可能性がある。
          }
        });
      }
    });

    const protocols = wsProtocols();

    // 【補足】この effect 内の接続状態（クロージャ変数）:
    // - disposed: クリーンアップ済み。releaseRequested: 解放要求済み。ended: PTY が終了した
    // - awaitingSnapshot / snapshot: 接続直後に届く snapshot 制御メッセージ待ちとその内容
    // - restoring: スナップショットを書き込み中の新しい端末（書き込み完了後に表示中の端末と差し替える）
    let disposed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let reconnectDelay = RECONNECT_INITIAL_MS;
    let lostNoticeWritten = false;
    let resizeTimeout: ReturnType<typeof setTimeout> | undefined;
    let releaseRequested = false;
    let releaseFallbackStarted = false;
    let ended = false;
    let awaitingSnapshot = true;
    let snapshot: { replay: boolean; handlesPrimaryDa: boolean } | undefined;
    let restoring: ReturnType<typeof createTerminal> | undefined;

    function startReleaseFallback() {
      if (releaseFallbackStarted) return;
      releaseFallbackStarted = true;
      releaseTerminal(baseUrl, terminalId, cwd, availability, protocols);
    }

    // 【補足】キー入力を UTF-8 バイト列（バイナリフレーム）でデーモンへ送る。非表示中は送らない。
    function sendInput(data: string) {
      if (!activeRef.current) return;
      const ws = wsRef.current;
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(new TextEncoder().encode(data));
      }
    }
    let disposable = term.onData(sendInput);

    // 【補足】接続（再接続）直後に届いたスナップショット（画面の過去出力）を、新しい端末インスタンスに
    // 書き込んでから表示中の端末と差し替える。書き込み中に切断・破棄された場合は差し替えない。
    // こうすることで再接続のたびに古い表示へ追記されて画面が重複するのを防ぐ。
    function restoreSnapshot(text: string, ws: WebSocket) {
      const next = createTerminal(snapshot!.handlesPrimaryDa);
      const replay = snapshot!.replay;
      snapshot = undefined;
      awaitingSnapshot = false;
      restoring = next;
      next.term.resize(term.cols, term.rows);
      // A new PTY's buffered output has never been answered. Reconnect history has.
      // 新しい PTY のバッファ済み出力にはまだ誰も応答していない。再接続時の履歴にはすでに応答済み。
      // 【補足】そのため replay=false（新規 PTY）のときだけ書き込み中から入力を転送し、xterm が出力中の
      // 問い合わせ（端末属性の照会など）に返す応答を PTY へ届ける。replay=true なら応答の二重送信を避ける。
      const liveInput = replay ? undefined : next.term.onData(sendInput);
      next.term.write(text, () => {
        if (disposed || wsRef.current !== ws || restoring !== next) {
          liveInput?.dispose();
          return;
        }
        const previous = term;
        next.term.options.theme = term.options.theme;
        disposable.dispose();
        ({ term, fit, host } = next);
        termRef.current = term;
        fitRef.current = fit;
        disposable = liveInput ?? term.onData(sendInput);
        restoring = undefined;
        containerRef.current!.replaceChildren(host);
        previous.dispose();
        fit.fit();
        sendCurrentResize();
        if (activeRef.current) term.focus();
      });
    }

    // 【補足】制御メッセージを処理し、処理したら true を返す。JSON として解釈できない、または未知の type なら
    // false を返し、呼び出し側でそのまま端末出力として表示する（NUL で始まる通常の出力を壊さないため）。
    function handleControl(raw: string): boolean {
      try {
        const ctrl = JSON.parse(raw.slice(CONTROL_FRAME_PREFIX.length)) as {
          type?: unknown;
          exitCode?: unknown;
          message?: unknown;
          replay?: unknown;
          handlesPrimaryDa?: unknown;
        };
        if (
          ctrl.type === 'snapshot' &&
          awaitingSnapshot &&
          !snapshot &&
          typeof ctrl.replay === 'boolean' &&
          typeof ctrl.handlesPrimaryDa === 'boolean'
        ) {
          snapshot = {
            replay: ctrl.replay,
            handlesPrimaryDa: ctrl.handlesPrimaryDa,
          };
          return true;
        } else if (ctrl.type === 'exit') {
          ended = true;
          const exitCode =
            typeof ctrl.exitCode === 'number' ? String(ctrl.exitCode) : '?';
          (restoring?.term ?? term).writeln(
            `\r\n\x1b[33m[${t('terminal.notice.exited', { exitCode })}]\x1b[0m`,
          );
          return true;
        } else if (ctrl.type === 'error') {
          const message =
            typeof ctrl.message === 'string'
              ? ctrl.message
              : t('terminal.notice.unknownError');
          (restoring?.term ?? term).writeln(
            `\r\n\x1b[31m[${t('terminal.notice.error', { message })}]\x1b[0m`,
          );
          return true;
        }
      } catch {
        // Preserve malformed NUL-prefixed PTY output below.
        // 不正な形の NUL 始まりの PTY 出力は、下で（通常出力として）そのまま残す。
      }
      return false;
    }

    function writeMessage(text: string) {
      if (!text.startsWith(CONTROL_FRAME_PREFIX) || !handleControl(text)) {
        term.write(text);
      }
    }

    // 【補足】受信処理。古い WebSocket（再接続で置き換え済み）からのメッセージは無視する。
    // バイナリを受信したとき:
    // - snapshot 予告済み → restoreSnapshot()
    // - 予告前にバイナリが来た → snapshot に対応しない古いデーモンとみなし、PTY を解放して
    //   「プロトコル不一致」を表示し、4002 で切断（再接続しない）
    // - それ以外 → 通常の端末出力として書き込む
    function handleMessage(event: MessageEvent, ws: WebSocket) {
      if (disposed || wsRef.current !== ws) return;
      if (typeof event.data === 'string') {
        writeMessage(event.data);
      } else {
        const text = new TextDecoder().decode(event.data as ArrayBuffer);
        if (snapshot) {
          restoreSnapshot(text, ws);
        } else if (awaitingSnapshot) {
          ended = true;
          releaseRequested = true;
          ws.send(CONTROL_FRAME_PREFIX + JSON.stringify({ type: 'release' }));
          term.writeln(`\r\n${t('terminal.notice.protocolMismatch')}`);
          ws.close(4002, 'Terminal protocol mismatch');
        } else {
          (restoring?.term ?? term).write(text);
        }
      }
    }

    // 【補足】resumeController: デーモン復帰待ち（waitUntilAvailable）をクリーンアップ時に中断するための AbortController。
    const resumeController = new AbortController();
    let waitingForDaemon = false;
    function writeReconnectNotice() {
      if (lostNoticeWritten) return;
      term.writeln(`\r\n\x1b[33m[${t('terminal.notice.reconnecting')}]\x1b[0m`);
      lostNoticeWritten = true;
    }
    // 【補足】接続処理。デーモンが利用不可（availability）なら「再接続中」を表示して復帰を待ち、
    // 復帰したら改めて connect() する。接続できたら初期サイズを通知し、切断時は再接続をスケジュールする。
    function connect() {
      if (disposed) return;
      if (availability && availability.getSnapshot() !== 'available') {
        if (waitingForDaemon) return;
        waitingForDaemon = true;
        writeReconnectNotice();
        void availability
          .waitUntilAvailable(resumeController.signal)
          .then(() => {
            waitingForDaemon = false;
            if (!disposed && !releaseRequested) connect();
          })
          .catch(() => {});
        return;
      }
      const ws = new WebSocket(
        buildWsUrl(baseUrl, terminalId, cwd, false),
        protocols.length > 0 ? protocols : undefined,
      );
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      ws.onopen = () => {
        if (releaseRequested) {
          ws.send(CONTROL_FRAME_PREFIX + JSON.stringify({ type: 'release' }));
          ws.close();
          return;
        }
        if (disposed) {
          ws.close();
          return;
        }
        awaitingSnapshot = true;
        snapshot = undefined;
        reconnectDelay = RECONNECT_INITIAL_MS;
        lostNoticeWritten = false;
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            CONTROL_FRAME_PREFIX +
              JSON.stringify({
                type: 'resize',
                cols: term.cols,
                rows: term.rows,
              }),
          );
        }
      };

      ws.onmessage = (event) => handleMessage(event, ws);

      ws.onerror = () => {
        // Errors surface through close; reconnect is handled there.
        // エラーは close として表面化するので、再接続はそちらで処理する。
      };

      // 【補足】切断時: 解放要求中なら（正常な終了コード以外で切れた場合）解放専用接続で再試行する。
      // PTY 終了済み・再試行不可コードなら何もしない。それ以外は待ち時間を倍にしながら
      // （上限 RECONNECT_MAX_MS）再接続する＝指数バックオフ。
      ws.onclose = async (event) => {
        if (releaseRequested) {
          if (!NON_RETRYABLE_CLOSE_CODES.has(event.code))
            startReleaseFallback();
          return;
        }
        if (disposed) return;
        if (ended || NON_RETRYABLE_CLOSE_CODES.has(event.code)) return;
        restoring?.term.dispose();
        restoring = undefined;
        writeReconnectNotice();
        if (availability) await availability.check();
        if (disposed || releaseRequested) return;
        reconnectTimer = setTimeout(connect, reconnectDelay);
        reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
      };
    }

    // 【補足】デーモンが利用不可になったら現在の接続を閉じ、onclose 経由の再接続（復帰待ち）に任せる。
    const unsubscribeAvailability = availability?.subscribe(() => {
      if (availability.getSnapshot() !== 'available') wsRef.current?.close();
    });
    const connectFrame = requestAnimationFrame(() => connect());

    // 【補足】このパネルの解放処理（releaseCallbacks に登録）。接続中なら release を送って閉じ、
    // 未接続なら解放専用接続（startReleaseFallback）で解放する。接続試行中（CONNECTING）なら onopen 側で送る。
    const release = () => {
      if (releaseRequested) return;
      releaseRequested = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      const ws = wsRef.current;
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(CONTROL_FRAME_PREFIX + JSON.stringify({ type: 'release' }));
        ws.close();
      } else if (!ws || ws.readyState !== WebSocket.CONNECTING) {
        startReleaseFallback();
      }
    };
    releaseCallbacks.set(terminalId, release);

    // Resize observer → send new size
    // ResizeObserver でコンテナのサイズ変化を検知 → 新しいサイズを送信する
    // 【補足】連続するリサイズは 100ms のデバウンス（debounce）でまとめる。
    const resizeObserver = new ResizeObserver(() => {
      if (!fitRef.current || !termRef.current) return;
      clearTimeout(resizeTimeout);
      resizeTimeout = setTimeout(() => {
        try {
          fitRef.current?.fit();
          sendCurrentResize();
        } catch {
          // Fit can throw if the terminal was disposed.
          // 端末が破棄済みだと fit が例外を投げることがある。
        }
      }, 100);
    });
    resizeObserver.observe(containerRef.current);

    if (activeRef.current) term.focus();

    // 【補足】クリーンアップ: タイマー・監視・リスナーを解除し、端末を破棄して WebSocket を閉じる。
    // 解放要求で接続試行中（CONNECTING）の WebSocket は閉じない（onopen で release を送らせるため）。
    // ここで閉じても PTY 自体はデーモン側に残り、再マウント時に同じ terminalId で再接続できる。
    return () => {
      disposed = true;
      resumeController.abort();
      unsubscribeAvailability?.();
      if (releaseCallbacks.get(terminalId) === release) {
        releaseCallbacks.delete(terminalId);
      }
      if (reconnectTimer) clearTimeout(reconnectTimer);
      cancelAnimationFrame(connectFrame);
      clearTimeout(resizeTimeout);
      resizeObserver.disconnect();
      disposable.dispose();
      restoring?.term.dispose();
      if (
        !releaseRequested ||
        wsRef.current?.readyState !== WebSocket.CONNECTING
      ) {
        wsRef.current?.close();
      }
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      wsRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, runtime, availability]);

  // 【補足】タブの表示/非表示の切り替え時: 表示されたらサイズ合わせ・再描画・サイズ通知を行って
  // フォーカスし、非表示になったらフォーカスを外す。
  useEffect(() => {
    const term = termRef.current;
    if (active) {
      try {
        fitRef.current?.fit();
        if (term) term.refresh(0, term.rows - 1);
        const ws = wsRef.current;
        if (term && ws?.readyState === WebSocket.OPEN) {
          ws.send(
            CONTROL_FRAME_PREFIX +
              JSON.stringify({
                type: 'resize',
                cols: term.cols,
                rows: term.rows,
              }),
          );
        }
      } catch {
        // The panel may be changing visibility while it unmounts.
        // アンマウント中に表示状態が変わっている可能性がある。
      }
      term?.focus();
    } else {
      term?.blur();
    }
  }, [active]);

  // 【補足】xterm.js の CSS は runtime.styles（文字列）を <style> で挿入する。読み込み中・失敗時は
  // コンテナ内にステータス表示を出す（端末作成時に replaceChildren で置き換えられる）。
  return (
    <div
      data-web-terminal
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        background: theme !== 'light' ? '#0a0a0a' : '#ffffff',
      }}
    >
      {runtime && runtime !== 'failed' && <style>{runtime.styles}</style>}
      <div
        ref={containerRef}
        style={{
          flex: 1,
          overflow: 'hidden',
          padding: '0.25rem 0.5rem',
        }}
      >
        {enabled && (!runtime || runtime === 'failed') && (
          <div role={runtime === 'failed' ? 'alert' : 'status'}>
            {t(runtime === 'failed' ? 'common.failedToLoad' : 'common.loading')}
          </div>
        )}
      </div>
    </div>
  );
}
