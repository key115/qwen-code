/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed（マネージド）エージェントのセッションに紐づくリモート端末（PTY）を
// ダイアログ内に xterm.js で表示し、WebSocket で入出力を中継する React コンポーネント。
// - 呼び出し元: packages/web-shell/client/components/managed/ManagedSessionsPage.tsx（端末ボタン押下時に表示）
// - 接続手順: ManagedAgentTerminalProvider.ticket() で短命チケットを取得 → webSocketUrl() に
//   サブプロトコル（managed-terminal-protocol.ts の managedTerminalProtocols）付きで接続。
// - 制御フレーム（先頭 NUL 文字 = CONTROL_FRAME_PREFIX の JSON）で resize / snapshot / exit / error / release をやり取りする。
// - 再接続は指数バックオフ（exponential backoff）。ダイアログを閉じたら PTY を解放する release フレームを必ず届ける。
// 関連: ../terminal/terminal-protocol.ts（定数・テーマ）、../terminal/use-terminal-runtime.ts（xterm の遅延ロード）。

import { useEffect, useRef } from 'react';
// 【補足】`import type` は型情報だけを読み込む構文で、実行時には消える（Java の import と違い
// 値として使えない）。xterm 本体は useTerminalRuntime() で動的ロードするため、ここでは型のみ参照する。
import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import { useTheme } from '../../themeContext';
import { useI18n } from '../../i18n';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '../ui/dialog';
import {
  CONTROL_FRAME_PREFIX,
  NON_RETRYABLE_CLOSE_CODES,
  RECONNECT_INITIAL_MS,
  RECONNECT_MAX_MS,
  xtermTheme,
} from '../terminal/terminal-protocol';
import { useTerminalRuntime } from '../terminal/use-terminal-runtime';
import { managedTerminalProtocols } from './managed-terminal-protocol';
import type { ManagedAgentTerminalProvider } from './managed-agent-provider';

// 【補足】ダイアログ全体（外側）に渡す props。terminal はチケット発行と WebSocket URL を提供する
// プロバイダー、terminalId は再接続時にも同じ PTY を復元するための安定 ID（newManagedTerminalId で生成）、
// clientId は接続元クライアントの識別子。onClose はダイアログを閉じる要求、restoreFocus は閉じた後に
// 元のボタン等へフォーカスを戻すためのコールバック。
interface ManagedTerminalPanelProps {
  terminal: ManagedAgentTerminalProvider;
  sessionId: string;
  terminalId: string;
  clientId: string;
  onClose(): void;
  restoreFocus(): void;
}

interface ManagedTerminalSurfaceProps {
  terminal: ManagedAgentTerminalProvider;
  sessionId: string;
  terminalId: string;
  clientId: string;
}

// 【補足】チケット取得の失敗が「恒久的な拒否（再試行しても無駄）」かどうかを判定する。
// true なら connect() は再接続をやめて「接続が失われた」通知を出し終了する。false なら再接続を続ける。
// error は fetch ラッパーが投げる任意の値なので unknown で受け、status / code を安全に取り出している。
function admissionRefused(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const status = (error as { status?: unknown }).status;
  // 401 is a credential refresh, not a refusal: the ticket POST re-derives its
  // headers on every attempt, so an expired short-lived token admits on the
  // next try once the host refreshes — never a terminal condition (the same
  // contract isAuthFailure documents in managed-request-error.ts).
  //
  // 日本語
  // 401 は資格情報の更新待ちであり拒否ではない。チケット取得の POST は試行のたびにヘッダーを
  // 作り直すため、期限切れの短命トークンもホスト側が更新すれば次の試行で通る。よって終了条件にはしない
  // （managed-request-error.ts の isAuthFailure が文書化している契約と同じ）。
  if (status === 401) return false;
  // 400 is a malformed identity (invalid Session/terminal id) and 403 a
  // permanent role refusal (only a Workspace operator may open a terminal),
  // 404 a gone Session/terminal; all are terminal — retrying cannot fix them.
  //
  // 日本語
  // 400 は ID の形式不正（Session / terminal id が無効）、403 は恒久的なロール拒否
  // （端末を開けるのは Workspace のオペレーターのみ）、404 は Session / 端末が既に存在しない。
  // いずれも再試行では解決しないので終了扱いにする。
  if (status === 400 || status === 403 || status === 404) return true;
  // 409 workspace_unavailable is deliberately retryable: it also answers a
  // binding that is not READY yet (bootstrapping or being replaced), which is
  // transient. Any other 409 (e.g. session_operation_active on a closed
  // Session) is a permanent answer, not a hiccup, so it must not retry forever.
  //
  // 日本語
  // 409 workspace_unavailable は意図的に再試行対象としている。バインディング（binding）がまだ READY でない
  // （起動中や差し替え中）場合にもこのコードが返るため、一時的な状態だからである。それ以外の 409
  // （例: クローズ済み Session に対する session_operation_active）は恒久的な回答であり、
  // 一時的な不調ではないので無限に再試行してはならない。
  if (status === 409) {
    return (error as { code?: unknown }).code !== 'workspace_unavailable';
  }
  return false;
}

// 【補足】端末本体（xterm を描画する領域）。ダイアログとは分離されており、
// useEffect 内で xterm の生成・WebSocket 接続・再接続・解放までのライフサイクルを一括管理する。
function ManagedTerminalSurface({
  terminal,
  sessionId,
  terminalId,
  clientId,
}: ManagedTerminalSurfaceProps) {
  const theme = useTheme();
  const { t } = useI18n();
  // 【補足】runtime は xterm ライブラリの遅延ロード結果。undefined = ロード中、'failed' = ロード失敗、
  // それ以外は { Terminal, FitAddon, styles } を持つオブジェクト（ユニオン型）。
  const runtime = useTerminalRuntime();
  // 【補足】tRef は最新の翻訳関数 t を保持する。接続処理の useEffect は t を依存配列に入れないため、
  // クロージャ内で古い t を使わないよう ref 経由で参照する（React の stale closure 対策）。
  const tRef = useRef(t);
  tRef.current = t;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    const term = termRef.current;
    if (term) term.options.theme = xtermTheme(theme);
  }, [theme]);

  // 【補足】メインの副作用。xterm 生成 → 初回フレームで接続 → メッセージ処理 → 再接続 → 後始末
  // （cleanup 関数で release フレーム送信）までを担う。依存値（terminal / sessionId 等）が変わると
  // cleanup が走って前の PTY を解放し、新しい接続をやり直す。
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !runtime || runtime === 'failed') return;
    const { Terminal, FitAddon } = runtime;

    // 【補足】xterm インスタンスを生成するヘルパー。handlesPrimaryDa は「Primary Device Attributes
    // 問い合わせ（CSI c）にこの端末側で応答しない（=ハンドラーが処理済み扱いにする）」かどうか。
    // snapshot 復元時にサーバーが既に応答済みなら true にして、二重応答を防ぐ。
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
    container.replaceChildren(host);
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

    // 【補足】この effect 内で共有する状態フラグ群（React state ではなくクロージャ変数なので再描画しない）。
    // - disposed: cleanup 済み。以降の非同期コールバックは何もしない。
    // - ended: PTY が終了した／恒久的に失われた。再接続しない。
    // - awaitingSnapshot / snapshot: 接続直後にサーバーから届く snapshot 制御フレームの待ち受け状態。
    // - restoring: snapshot 本文を書き込み中の新しい xterm（書き込み完了後に差し替える）。
    // - releaseRequested / releaseDelivered / releaseFallbackStarted: ダイアログを閉じた際の PTY 解放の進捗。
    // - connectStarted: 一度でも接続を開始したか（StrictMode の二重マウント対策に使う）。
    let disposed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let reconnectDelay = RECONNECT_INITIAL_MS;
    let resizeTimeout: ReturnType<typeof setTimeout> | undefined;
    let ended = false;
    let noticeWritten = false;
    let awaitingSnapshot = true;
    let snapshot: { replay: boolean; handlesPrimaryDa: boolean } | undefined;
    let restoring: ReturnType<typeof createTerminal> | undefined;
    let ticketRequest: AbortController | undefined;
    let releaseRequested = false;
    let releaseDelivered = false;
    let releaseFallbackStarted = false;
    let connectStarted = false;

    function writeNotice(message: string, color: '31' | '33') {
      term.writeln(`\r\n\x1b[${color}m[${message}]\x1b[0m`);
    }

    function writeReconnectNotice() {
      if (noticeWritten) return;
      writeNotice(tRef.current('terminal.notice.reconnecting'), '33');
      noticeWritten = true;
    }

    function writeLostNotice() {
      // The lost notice is the terminal state: it must replace a stale
      // "reconnecting" notice, not be swallowed by the shared latch. It goes
      // to the restoring terminal when one is pending so the post-replay
      // swap keeps it on screen instead of leaving it on the disposed one.
      //
      // 日本語
      // 「接続が失われた」通知は最終状態を表すので、古い「再接続中」通知を上書きする必要があり、
      // 共有ラッチ（noticeWritten）で握りつぶされてはならない。復元中の端末があればそちらに書き込む。
      // そうすればリプレイ後の差し替えで画面に残り、破棄される側の端末に書かれて消えることがない。
      (restoring?.term ?? term).writeln(
        `\r\n\x1b[31m[${tRef.current('terminal.notice.lost')}]\x1b[0m`,
      );
      noticeWritten = true;
    }

    // The worker releases a PTY only on an explicit release frame (the
    // release=1 upgrade is not forwarded by the relay), so when the live
    // socket cannot carry the frame — never created, still CONNECTING, or
    // already closed — a dedicated short-lived connection must deliver it,
    // or the shell and its durable hold outlive the dialog. Mirrors the
    // daemon panel's releaseTerminal: 4004 confirms the release; any other
    // answer retries, bounded at three attempts.
    //
    // 日本語
    // ワーカーは明示的な release フレームを受け取ったときだけ PTY を解放する（release=1 付きの
    // アップグレード要求はリレーが転送しない）。そのため、ライブのソケットがフレームを運べない場合
    // （未作成、まだ CONNECTING、既にクローズ済み）は、専用の短命な接続で release を届けなければならない。
    // さもないとシェルとその永続的な保持がダイアログより長生きしてしまう。daemon 側パネルの
    // releaseTerminal と同じ方式で、クローズコード 4004 が解放完了の確認、それ以外は最大 3 回まで再試行する。
    function startReleaseFallback() {
      if (releaseFallbackStarted) return;
      releaseFallbackStarted = true;
      let attempts = 0;
      const deliver = async () => {
        attempts += 1;
        let ticket: string;
        try {
          const result = await terminal.ticket(sessionId, terminalId, {
            clientId,
          });
          ticket = result.ticket;
          if (typeof ticket !== 'string' || !ticket) {
            throw new Error('Terminal ticket is missing');
          }
        } catch {
          if (attempts < 3) {
            setTimeout(() => void deliver(), RECONNECT_INITIAL_MS);
          }
          return;
        }
        const ws = new WebSocket(
          terminal.webSocketUrl(sessionId, terminalId),
          managedTerminalProtocols(ticket),
        );
        ws.onopen = () => {
          ws.send(CONTROL_FRAME_PREFIX + JSON.stringify({ type: 'release' }));
        };
        ws.onerror = () => ws.close();
        ws.onclose = (event) => {
          if (event.code === 4004 || attempts >= 3) return;
          setTimeout(() => void deliver(), RECONNECT_INITIAL_MS);
        };
      };
      void deliver();
    }

    // 【補足】再接続を予約する。待ち時間は呼ぶたびに倍増し RECONNECT_MAX_MS で頭打ち（指数バックオフ）。
    // 待ち時間のリセットは snapshot 受信時（handleControl 内）にのみ行う。
    function scheduleReconnect() {
      if (disposed || ended) return;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        void connect();
      }, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
    }

    function sendInput(data: string) {
      const ws = wsRef.current;
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(new TextEncoder().encode(data));
      }
    }
    // 【補足】キー入力（onData）を WebSocket へ送る購読。端末を差し替えるたびに付け替えるので let。
    let disposable = term.onData(sendInput);

    // 【補足】snapshot 制御フレームの直後に届くバイナリ（画面の再現データ）を新しい xterm に書き込み、
    // 書き込み完了後に表示中の端末と差し替える。手順:
    // 1. snapshot の設定で新しい xterm を作り、現在と同じサイズにする。
    // 2. replay=false（新規 PTY の出力）なら、端末からの自動応答も送れるよう入力購読を先に付ける。
    // 3. write 完了コールバックで、まだこの接続が有効なら古い端末を破棄して新しい端末を表示する。
    // `snapshot!` の `!` は非 null アサーション（TypeScript に「null/undefined ではない」と伝える）。
    function restoreSnapshot(text: string, ws: WebSocket) {
      const next = createTerminal(snapshot!.handlesPrimaryDa);
      const replay = snapshot!.replay;
      snapshot = undefined;
      awaitingSnapshot = false;
      restoring = next;
      next.term.resize(term.cols, term.rows);
      // A new PTY's buffered output has never been answered. Reconnect history has.
      // 新しい PTY のバッファ済み出力にはまだ誰も応答していない。再接続時の履歴は応答済みである。
      const liveInput = replay ? undefined : next.term.onData(sendInput);
      next.term.write(text, () => {
        // A null socket means no successor replaced this one: the close that
        // produced it may be the worker's normal post-replay close (snapshot
        // → replay → exit → 4000), whose replayed screen and exit notice must
        // still reach the container. Only a different live socket rejects.
        //
        // 日本語
        // ソケットが null なのは後継の接続に置き換えられていないことを意味する。その close は
        // ワーカーの正常なリプレイ後クローズ（snapshot → replay → exit → 4000）かもしれず、
        // リプレイした画面と終了通知はコンテナへ表示しなければならない。拒否するのは、
        // 別のライブソケットに置き換わっている場合だけである。
        if (
          disposed ||
          (wsRef.current !== null && wsRef.current !== ws) ||
          restoring !== next
        ) {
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
        term.focus();
      });
    }

    // 【補足】NUL 始まりのテキストフレームを制御メッセージとして解釈する。処理できたら true、
    // JSON として壊れている・未知の type なら false を返し、呼び出し側（writeMessage）は通常の PTY 出力として表示する。
    // - snapshot: 次のバイナリフレームが画面再現データであることの予告（replay / handlesPrimaryDa を保持）
    // - exit: PTY プロセスが終了した（ended=true にして再接続しない）
    // - error: サーバー側エラーを赤字で表示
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
          // A delivered snapshot proves the worker is responsive; only now
          // reset the backoff. Resetting on mere socket open would let a peer
          // that accepts and immediately closes reconnect at the initial
          // interval forever.
          //
          // 日本語
          // snapshot が届いたことはワーカーが応答可能である証拠なので、ここで初めてバックオフをリセットする。
          // 単にソケットが open しただけでリセットすると、接続を受け付けて即クローズする相手に対して
          // 初期間隔のまま永遠に再接続し続けてしまう。
          reconnectDelay = RECONNECT_INITIAL_MS;
          return true;
        } else if (ctrl.type === 'exit') {
          ended = true;
          const exitCode =
            typeof ctrl.exitCode === 'number' ? String(ctrl.exitCode) : '?';
          (restoring?.term ?? term).writeln(
            `\r\n\x1b[33m[${tRef.current('terminal.notice.exited', { exitCode })}]\x1b[0m`,
          );
          return true;
        } else if (ctrl.type === 'error') {
          const message =
            typeof ctrl.message === 'string'
              ? ctrl.message
              : tRef.current('terminal.notice.unknownError');
          (restoring?.term ?? term).writeln(
            `\r\n\x1b[31m[${tRef.current('terminal.notice.error', { message })}]\x1b[0m`,
          );
          return true;
        }
      } catch {
        // Preserve malformed NUL-prefixed PTY output below.
        // JSON として解釈できない NUL 始まりの PTY 出力は、下（false を返した先）でそのまま表示する。
      }
      return false;
    }

    function writeMessage(text: string) {
      if (!text.startsWith(CONTROL_FRAME_PREFIX) || !handleControl(text)) {
        term.write(text);
      }
    }

    // 【補足】WebSocket の受信処理。古いソケット（置き換え済み）からのメッセージは無視する。
    // - 文字列フレーム: 制御フレームまたは PTY 出力
    // - バイナリフレーム: snapshot 予告後なら画面復元、snapshot を待っているのに予告なしで来たら
    //   プロトコル不一致として release を送り 4002 でクローズ、それ以外は通常の PTY 出力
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
          ws.send(CONTROL_FRAME_PREFIX + JSON.stringify({ type: 'release' }));
          term.writeln(
            `\r\n${tRef.current('terminal.notice.protocolMismatch')}`,
          );
          ws.close(4002, 'Terminal protocol mismatch');
        } else {
          (restoring?.term ?? term).write(text);
        }
      }
    }

    // 【補足】接続処理本体（非同期）。
    // 1. AbortController 付きでチケットを取得（cleanup 時に abort して待ちを打ち切る）。
    // 2. 失敗時: admissionRefused なら終了、それ以外は「再接続中」を表示して scheduleReconnect。
    // 3. 成功時: WebSocket を開き、onopen / onmessage / onclose を設定する。
    // await の後は状況が変わっている可能性があるため、disposed / aborted を毎回確認している。
    async function connect() {
      if (disposed || ended) return;
      connectStarted = true;
      const ticketRequestController = new AbortController();
      ticketRequest = ticketRequestController;
      let ticket: string;
      try {
        const result = await terminal.ticket(sessionId, terminalId, {
          clientId,
          signal: ticketRequestController.signal,
        });
        ticket = result.ticket;
        if (typeof ticket !== 'string' || !ticket) {
          throw new Error('Terminal ticket is missing');
        }
      } catch (error) {
        if (disposed || ticketRequestController.signal.aborted) return;
        ticketRequest = undefined;
        if (admissionRefused(error)) {
          ended = true;
          writeLostNotice();
          return;
        }
        writeReconnectNotice();
        scheduleReconnect();
        return;
      }
      if (disposed || ticketRequestController.signal.aborted) return;
      ticketRequest = undefined;

      const ws = new WebSocket(
        terminal.webSocketUrl(sessionId, terminalId),
        managedTerminalProtocols(ticket),
      );
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      ws.onopen = () => {
        if (releaseRequested) {
          // The dialog closed while this handshake was in flight; deliver
          // the release now that the socket can carry it.
          // ハンドシェイク中にダイアログが閉じられた。ソケットが使えるようになった今、release を届ける。
          ws.send(CONTROL_FRAME_PREFIX + JSON.stringify({ type: 'release' }));
          releaseDelivered = true;
          ws.close();
          return;
        }
        if (disposed) {
          ws.close();
          return;
        }
        // 【補足】接続のたびに snapshot 待ち状態に戻し、まず現在の端末サイズを送る
        // （サーバーはそのサイズで PTY を用意・復元する）。
        awaitingSnapshot = true;
        snapshot = undefined;
        noticeWritten = false;
        ws.send(
          CONTROL_FRAME_PREFIX +
            JSON.stringify({
              type: 'resize',
              cols: term.cols,
              rows: term.rows,
            }),
        );
        term.focus();
      };

      ws.onmessage = (event) => handleMessage(event, ws);

      ws.onerror = () => {
        // Errors surface through close; reconnect is handled there.
        // エラーは必ず close として表面化するので、再接続はそちら（onclose）で扱う。
      };

      ws.onclose = (event) => {
        if (wsRef.current === ws) wsRef.current = null;
        if (releaseRequested) {
          // A release frame already sent on a live socket is delivered by
          // the closing handshake, so the local close code (1000/1005)
          // that follows it must not start a second release connection.
          // Only when no frame was delivered does the close code decide:
          // 4004 confirms the worker released the PTY, other non-retryable
          // codes mean the terminal is already gone, and anything else
          // means the frame may not have landed — the dedicated connection
          // retries.
          //
          // 日本語
          // ライブのソケットで送信済みの release フレームはクローズハンドシェイクで届くので、その後に続く
          // ローカルのクローズコード（1000/1005）で 2 本目の release 接続を始めてはならない。
          // フレームを届けていない場合に限りクローズコードで判断する: 4004 はワーカーが PTY を解放した確認、
          // その他の再試行不可コードは端末が既に無いこと、それ以外はフレームが届いていない可能性があるので
          // 専用接続で再試行する。
          if (!releaseDelivered && !NON_RETRYABLE_CLOSE_CODES.has(event.code)) {
            startReleaseFallback();
          }
          return;
        }
        // 【補足】ここからは通常の切断処理。既に別ソケットに置き換わっていれば何もしない。
        // 4002（プロトコル不一致）や再試行不可コードなら終了、それ以外は再接続を予約する。
        if (disposed || wsRef.current !== null) return;
        if (ended) return;
        restoring?.term.dispose();
        restoring = undefined;
        if (event.code === 4002) {
          ended = true;
          writeNotice(tRef.current('terminal.notice.protocolMismatch'), '31');
          return;
        }
        if (NON_RETRYABLE_CLOSE_CODES.has(event.code)) {
          ended = true;
          writeLostNotice();
          return;
        }
        writeReconnectNotice();
        scheduleReconnect();
      };
    }

    // 【補足】最初の描画フレームでサイズを合わせてから接続を始める（DOM がレイアウトされる前に
    // fit するとサイズが 0 になるため）。`void` は Promise を意図的に待たないことを示す。
    const connectFrame = requestAnimationFrame(() => {
      try {
        fit.fit();
        sendCurrentResize();
      } catch {
        // The dialog may close before the panel has a measurable size.
        // パネルが計測可能なサイズになる前にダイアログが閉じられることがある。
      }
      void connect();
    });

    // 【補足】コンテナのサイズ変化を監視し、100ms のデバウンス後に xterm を再フィットして
    // 新しい cols/rows をサーバーへ通知する。
    const resizeObserver = new ResizeObserver(() => {
      if (!fitRef.current || !termRef.current) return;
      clearTimeout(resizeTimeout);
      resizeTimeout = setTimeout(() => {
        try {
          fitRef.current?.fit();
          sendCurrentResize();
        } catch {
          // Fit can throw if the terminal was disposed.
          // 端末が破棄済みだと fit は例外を投げることがある。
        }
      }, 100);
    });
    resizeObserver.observe(container);

    // 【補足】cleanup（アンマウント時・依存値変更時に React が呼ぶ）。タイマー・監視を止め、
    // PTY がまだ生きていれば release を届ける。ソケットの状態別の扱い:
    // - ended: PTY は終了済みなので単にクローズ
    // - OPEN: その場で release を送ってクローズ
    // - 未作成 / CLOSING / CLOSED: 接続を始めていたなら専用接続（startReleaseFallback）で release
    // - CONNECTING: 開いたままにし、onopen 側で release を送る
    return () => {
      disposed = true;
      ticketRequest?.abort();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      cancelAnimationFrame(connectFrame);
      clearTimeout(resizeTimeout);
      resizeObserver.disconnect();
      disposable.dispose();
      restoring?.term.dispose();
      releaseRequested = !ended;
      const ws = wsRef.current;
      if (ended) {
        // The PTY already exited; there is nothing to release. A release
        // connection would re-create a fresh PTY under the reused terminal
        // id only to kill it again.
        // PTY は既に終了しているので解放するものはない。release 接続をすると、再利用される端末 ID で
        // 新しい PTY を作ってまた殺すだけになる。
        ws?.close();
      } else if (ws?.readyState === WebSocket.OPEN) {
        ws.send(CONTROL_FRAME_PREFIX + JSON.stringify({ type: 'release' }));
        releaseDelivered = true;
        ws.close();
      } else if (!ws || ws.readyState !== WebSocket.CONNECTING) {
        // No live socket can carry the release frame (ticket still in
        // flight, reconnect backoff, or an already-closed socket). A plain
        // close only detaches the worker's listeners, so the dedicated
        // connection must deliver the release instead — but only for a
        // terminal that actually began connecting: a StrictMode mount that
        // never connected must not release the id the surviving mount uses.
        //
        // 日本語
        // release フレームを運べるライブソケットが無い（チケット取得中、再接続待ち、またはクローズ済み）。
        // 単なる close はワーカー側のリスナーを外すだけなので、専用接続で release を届ける必要がある。
        // ただし実際に接続を始めた端末に限る: 一度も接続しなかった StrictMode のマウント
        // （開発時の二重マウント）が、生き残ったマウントの使う ID を解放してはならない。
        if (connectStarted) {
          startReleaseFallback();
        }
      }
      // A CONNECTING socket is deliberately left open: closing it would
      // abort the handshake, and its onopen delivers the release instead.
      // CONNECTING 中のソケットは意図的に開いたままにする。閉じるとハンドシェイクが中断されるため、
      // 代わりに onopen で release を届ける。
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      wsRef.current = null;
    };
    // 【補足】theme は意図的に依存配列から外している（テーマ変更は上の別 effect で反映し、接続し直さない）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminal, sessionId, terminalId, clientId, runtime]);

  // 【補足】runtime ロード完了後は xterm の CSS を <style> で注入し、コンテナに xterm を描画する。
  // ロード中・失敗時はコンテナ内に状態メッセージを表示する。
  return (
    <>
      {runtime && runtime !== 'failed' && <style>{runtime.styles}</style>}
      <div
        ref={containerRef}
        data-managed-terminal
        className="min-h-0 flex-1 overflow-hidden rounded-md"
        style={{
          padding: '0.25rem 0.5rem',
          background: theme === 'light' ? '#ffffff' : '#0a0a0a',
        }}
      >
        {(!runtime || runtime === 'failed') && (
          <div role={runtime === 'failed' ? 'alert' : 'status'}>
            {t(runtime === 'failed' ? 'common.failedToLoad' : 'common.loading')}
          </div>
        )}
      </div>
    </>
  );
}

// 【補足】外部公開されるダイアログ版コンポーネント。常に open で描画し、閉じる操作（×ボタン）でのみ
// onClose を呼ぶ。Escape・外側クリックではダイアログを閉じない（下の JSX 属性のコメント参照）。
// 閉じた後のフォーカスは Radix の既定動作を止めて restoreFocus() に任せる。
export function ManagedTerminalPanel({
  terminal,
  sessionId,
  terminalId,
  clientId,
  onClose,
  restoreFocus,
}: ManagedTerminalPanelProps) {
  const { t } = useI18n();
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        className="flex h-[85vh] max-w-5xl flex-col sm:max-w-5xl"
        // Escape belongs to the terminal application (e.g. leaving Vim insert
        // mode); Radix would otherwise dismiss the dialog and release the PTY.
        // Close stays available through the explicit dialog close control.
        // Escape キーは端末内のアプリケーションのもの（例: Vim の挿入モード解除）。そうしないと Radix が
        // ダイアログを閉じて PTY を解放してしまう。閉じる操作は明示的な閉じるボタンで引き続き可能。
        onEscapeKeyDown={(event) => {
          event.preventDefault();
        }}
        // A click on the modal backdrop (or any outside interaction) must not
        // dismiss the dialog either: that would unmount the surface and release
        // the running PTY, the same outcome the Escape guard prevents.
        // モーダル背景のクリック（や外側での操作）でもダイアログを閉じてはならない。閉じると表示領域が
        // アンマウントされ実行中の PTY が解放される。Escape のガードが防いでいるのと同じ結果になるため。
        onPointerDownOutside={(event) => {
          event.preventDefault();
        }}
        onInteractOutside={(event) => {
          event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          restoreFocus();
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('terminal.title')}</DialogTitle>
        </DialogHeader>
        <ManagedTerminalSurface
          terminal={terminal}
          sessionId={sessionId}
          terminalId={terminalId}
          clientId={clientId}
        />
      </DialogContent>
    </Dialog>
  );
}
