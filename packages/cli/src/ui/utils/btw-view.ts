/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Projects one /btw request of the session store into the TUI's btw item.
 *
 * Only one request is on screen at a time. Showing another one detaches the
 * current view without cancelling its request; `cancelBtw()` (Esc, Ctrl+C,
 * dismiss) aborts the view's controller, which cancels the request if it is
 * still running. The request lifecycle itself belongs to the store.
 *
 * 日本語
 * セッションストアにある /btw リクエスト 1 件を、TUI の btw 表示アイテムへ射影（変換）する。
 *
 * 画面に表示するリクエストは常に 1 件だけ。別のリクエストを表示すると現在のビューは切り離される
 * （detach）が、そのリクエスト自体はキャンセルされない。`cancelBtw()`（Esc、Ctrl+C、閉じる操作）は
 * ビューのコントローラーを中断（abort）し、まだ実行中ならリクエストもキャンセルする。
 * リクエストのライフサイクル自体はストアが管理する。
 */

// 【補足】このファイルの役割: /btw（メインの応答を止めずに投げる補助的な質問）の結果表示を管理する
// ビュー層。データ本体は packages/core/src/agents/btw-session.ts の BtwSession が持ち、
// ここは購読（subscribe）して変化のたびに BtwProps を組み立て、ui.setBtwItem() で TUI に渡す。
// 主な呼び出し元:
// - packages/cli/src/ui/commands/btwCommand.ts: showBtwRequest() で表示を開始
// - packages/cli/src/ui/components/InputPrompt.tsx: 空のプロンプトでのキー入力を handleBtwViewKey() へ
// - packages/cli/src/acp-integration/*.ts: formatBtwToolCallNotice() の文言だけを共有
// 【補足】状態はモジュールスコープの activeView（現在表示中のビュー、最大 1 件）で持つ。
// React の state ではないため、変化を画面に反映するには render() → setBtwItem() を明示的に呼ぶ。

import type {
  BtwRequest,
  BtwSession,
} from '@qwen-code/qwen-code-core/agents/btw-session.js';
import type { CommandContext } from '../commands/types.js';
import type { Key } from '../contexts/KeypressContext.js';
import { MessageType, type BtwProps } from '../types.js';
import { t } from '../../i18n/index.js';
import { copyToClipboard } from './commandUtils.js';

// 【補足】/btw は回答専用（ツールを使わない）の問い合わせなので、モデルがツールを呼ぼうとした場合は
// 回答の代わりにこの案内文を表示する。TUI と ACP の両方で同じ文言を使う。
export function formatBtwToolCallNotice(toolName: string): string {
  return t(
    '(The model tried to call {{tool}} instead of answering directly. Try rephrasing or ask in the main conversation.)',
    { tool: toolName },
  );
}

// 【補足】コマンドコンテキストの ui から、このファイルが使う 2 つ（表示アイテムの設定関数と、
// 中断用 AbortController を入れる ref）だけを Pick で抜き出した型。依存を最小にしてテストしやすくする。
type BtwViewUi = Pick<
  CommandContext['ui'],
  'setBtwItem' | 'btwAbortControllerRef'
>;

// 【補足】表示中ビュー 1 件分の内部状態。
interface BtwView {
  ui: BtwViewUi;
  session: BtwSession;
  // 【補足】このビューが表示対象とするリクエストの ID。
  requestId: string;
  /** Id of the browsed exchange, or null for the request itself. （閲覧中の過去のやり取りの ID。リクエスト自体を表示している場合は null。） */
  browseId: string | null;
  /** True after ←/→ enables `c`/`x` until the next other key. （←/→ を押した後、別のキーが押されるまで true になり、その間は `c`/`x` が有効になる。） */
  shortcuts: boolean;
  // 【補足】一時的な通知（「クリップボードにコピーしました」など）と、それを消すタイマー。
  // retryTimer は再試行までの残り秒数を 1 秒ごとに再描画するためのタイマー。
  // ReturnType<typeof setTimeout> は Node とブラウザで setTimeout の戻り値型が違うのを吸収する書き方。
  notice?: NonNullable<BtwProps['notice']>;
  noticeTimer?: ReturnType<typeof setTimeout>;
  retryTimer?: ReturnType<typeof setTimeout>;
  // 【補足】購読解除・タイマー停止などの後片付けを行う関数（リクエストはキャンセルしない）。
  detach: () => void;
}

// 【補足】通知を表示しておく時間（ミリ秒）。
const NOTICE_MS = 2000;

// 【補足】現在画面に出ているビュー。表示は常に 1 件だけなのでモジュール単位で 1 つ持つ。
let activeView: BtwView | null = null;

// 【補足】指定リクエストの表示を開始する。btwCommand.ts から、新規の /btw 実行時や
// 既存リクエストの再表示時に呼ばれる。手順:
//   1. 既存ビューがあれば detach（リクエストは継続させたまま表示だけ切り離す）。
//   2. 新しい AbortController を作り、abort されたらビューを外してリクエストも中断する。
//   3. session.subscribe() でストアの変化ごとに render() する。
//   4. コントローラーを ui.btwAbortControllerRef に登録し、cancelBtw()（slashCommandProcessor.ts）
//      から中断できるようにする。
export function showBtwRequest(
  ui: BtwViewUi,
  session: BtwSession,
  requestId: string,
): void {
  activeView?.detach();

  const controller = new AbortController();
  const view: BtwView = {
    ui,
    session,
    requestId,
    browseId: null,
    shortcuts: false,
    detach: () => {
      unsubscribe();
      controller.signal.removeEventListener('abort', onAbort);
      clearTimeout(view.noticeTimer);
      clearTimeout(view.retryTimer);
      if (activeView === view) activeView = null;
    },
  };
  // 【補足】onAbort と unsubscribe は const で後から宣言しているが、detach はアロー関数なので
  // 実際に呼ばれる時点（宣言後）には初期化済みであり、TDZ（一時的デッドゾーン）エラーにはならない。
  const onAbort = () => {
    view.detach();
    session.abort(requestId);
  };
  controller.signal.addEventListener('abort', onAbort);
  const unsubscribe = session.subscribe(() => render(view));

  ui.btwAbortControllerRef.current = controller;
  activeView = view;
  render(view);
}

/**
 * Handles a key typed into the empty prompt while a btw item is shown:
 * ←/→ enter browse mode, `c` copies and `x` clears earlier answers while in
 * that mode, Space/Enter dismiss a settled item. The first other key leaves
 * browse mode and is handled as normal input, so a prompt that starts with
 * `c` or `x` is no longer swallowed. Returns true when the key was consumed.
 *
 * 日本語
 * btw アイテムの表示中に、空のプロンプトで入力されたキーを処理する。
 * ←/→ で閲覧モードに入り、そのモード中は `c` で回答をコピー、`x` で過去の回答を消去する。
 * Space/Enter は完了済みのアイテムを閉じる。それ以外のキーが押されると閲覧モードを抜け、そのキーは
 * 通常の入力として扱われるので、`c` や `x` で始まるプロンプトが飲み込まれることはない。
 * キーを消費した場合は true を返す。
 * 【補足】呼び出し元は packages/cli/src/ui/components/InputPrompt.tsx。false を返すと
 * InputPrompt 側が通常のキー入力処理を続ける。
 */
export function handleBtwViewKey(key: Key): boolean {
  const view = activeView;
  if (!view) return false;
  // 【補足】Ctrl/Meta 付きのキーや貼り付けは通常処理に任せる（閲覧モードは解除）。
  if (key.ctrl || key.meta || key.paste) {
    exitBrowseMode(view);
    return false;
  }
  if (key.name === 'left' || key.name === 'right') {
    return browseBtwHistory(key.name === 'left' ? 'older' : 'newer');
  }
  if (view.shortcuts) {
    if (key.sequence === 'c' && copyBtwAnswer()) return true;
    if (key.sequence === 'x' && clearBtwHistory()) return true;
  }
  // 【補足】Enter/Space で閉じるのは「自分のリクエストが完了済み」かつ「表示中の内容が確定済み」の
  // ときだけ。まだ実行中なら閉じずに、通常の入力（送信や空白入力）として扱わせる。
  // `?.outcome === null` は「リクエストが存在し、outcome が null（実行中）」を意味する。
  // `project(view)?.isPending !== false` は、表示内容が無い（undefined）場合も含めて true になる。
  if (key.name === 'return' || key.sequence === ' ') {
    const ownRequest = view.session.getRequest(view.requestId);
    if (ownRequest?.outcome === null || project(view)?.isPending !== false) {
      exitBrowseMode(view);
      return false;
    }
    dismissBtwView();
    return true;
  }
  exitBrowseMode(view);
  return false;
}

/** Hides the btw area without cancelling a request that is still running. （実行中のリクエストはキャンセルせずに btw の表示領域を隠す。） */
export function dismissBtwView(): void {
  const view = activeView;
  if (!view) return;
  view.detach();
  view.ui.btwAbortControllerRef.current = null;
  view.ui.setBtwItem(null);
}

// 【補足】browseId の遷移:
//   - 'older': 未閲覧（-1）なら最新の過去回答へ、閲覧中なら 1 つ古いものへ（先頭で止まる）。
//   - 'newer': 閲覧中のときだけ動き、最新の過去回答を越えたら null（リクエスト本体の表示）に戻る。
/** Moves through earlier answers. Returns false when there is nothing to browse. （過去の回答を順に移動する。閲覧できるものが無ければ false を返す。） */
export function browseBtwHistory(direction: 'older' | 'newer'): boolean {
  const view = activeView;
  if (!view) return false;
  const exchanges = browsableExchanges(view);
  const count = exchanges.length;
  if (count === 0) return false;
  const current = exchanges.findIndex(
    (exchange) => exchange.id === view.browseId,
  );
  if (direction === 'older') {
    view.browseId =
      current === -1
        ? exchanges[count - 1].id
        : exchanges[Math.max(0, current - 1)].id;
  } else if (view.browseId !== null) {
    view.browseId =
      current === -1 || current >= count - 1 ? null : exchanges[current + 1].id;
  }
  view.shortcuts = true;
  render(view);
  return true;
}

// 【補足】ストアから削除すると subscribe 経由で render() が呼ばれるため、ここでは再描画しない。
/** Drops the earlier answers, keeping the one on screen. （画面上の回答は残し、過去の回答を破棄する。） */
export function clearBtwHistory(): boolean {
  const view = activeView;
  if (!view) return false;
  const ids = browsableExchanges(view).map((exchange) => exchange.id);
  if (ids.length === 0) return false;
  view.browseId = null;
  view.session.removeExchanges(ids);
  return true;
}

// 【補足】copy 引数はデフォルトで copyToClipboard。テストで差し替えられるようにする依存性注入。
// コピーは非同期（Promise）だが、`void` で待たずに捨て、完了・失敗時に通知を出すだけにする。
// 戻り値 true は「コピーを開始した（キーを消費した）」の意味で、成功したかどうかではない。
/** Copies the displayed answer. Returns false when there is none to copy. （表示中の回答をコピーする。コピーできるものが無ければ false を返す。） */
export function copyBtwAnswer(
  copy: (text: string) => Promise<void> = copyToClipboard,
): boolean {
  const view = activeView;
  if (!view) return false;
  const displayed = project(view);
  if (!displayed || displayed.isPending || displayed.isError) return false;
  void copy(displayed.answer).then(
    () => setNotice(view, { text: t('Copied to clipboard') }),
    () => setNotice(view, { text: t('Copy failed'), isError: true }),
  );
  return true;
}

function exitBrowseMode(view: BtwView): void {
  if (!view.shortcuts) return;
  view.shortcuts = false;
  render(view);
}

// 【補足】通知を表示し、NOTICE_MS 後に消す。非同期のコピー完了時にビューが既に入れ替わって
// いれば（activeView !== view）何もしない。
function setNotice(
  view: BtwView,
  notice: NonNullable<BtwProps['notice']>,
): void {
  if (activeView !== view) return;
  clearTimeout(view.noticeTimer);
  view.notice = notice;
  render(view);
  view.noticeTimer = setTimeout(() => {
    view.notice = undefined;
    render(view);
  }, NOTICE_MS);
}

// 【補足】閲覧対象の過去のやり取り（表示中のリクエスト自身を除く回答済みのもの）。
function browsableExchanges(view: BtwView) {
  return view.session
    .getSnapshot()
    .exchanges.filter((exchange) => exchange.id !== view.requestId);
}

// 【補足】現在の状態から BtwProps を作り、TUI の btw アイテムを更新する。
// 表示すべき内容が無い（キャンセル済みなど）ならビューを外して表示を消す。
// 再試行待ち（retryStatus あり）の間は、残り秒数のカウントダウンのため 1 秒ごとに自分自身を再描画する。
function render(view: BtwView): void {
  if (activeView !== view) return;
  const btw = project(view);
  if (!btw) {
    view.detach();
    view.ui.btwAbortControllerRef.current = null;
    view.ui.setBtwItem(null);
    return;
  }
  clearTimeout(view.retryTimer);
  if (btw.retryStatus) {
    view.retryTimer = setTimeout(() => render(view), 1000);
  }
  view.ui.setBtwItem({ type: MessageType.BTW, btw });
}

// 【補足】ビューの状態を表示用の BtwProps に変換する（射影）。優先順位:
//   1. 閲覧モード中（browseId あり）→ その過去のやり取り。見つからなければ browseId をリセット。
//   2. ストアにリクエストが残っている → projectRequest() で実行中/結果を表示。
//   3. リクエストは消えたが回答済みのやり取りとして残っている → その内容。
//   4. どれも無い → null（表示を消す）。
// common の `...(条件 ? { key: 値 } : {})` は、条件が偽ならプロパティ自体を付けない書き方
// （undefined を値として入れるのとは区別される）。
function project(view: BtwView): BtwProps | null {
  const exchanges = browsableExchanges(view);
  const ownRequestPending =
    view.session.getRequest(view.requestId)?.outcome === null;
  const common = {
    historyCount: exchanges.length,
    ...(view.shortcuts ? { browsing: true } : {}),
    ...(ownRequestPending ? { ownRequestPending: true } : {}),
    ...(view.notice ? { notice: view.notice } : {}),
  };

  if (view.browseId !== null) {
    const index = exchanges.findIndex(
      (exchange) => exchange.id === view.browseId,
    );
    if (index !== -1) {
      const exchange = exchanges[index];
      return {
        ...common,
        question: exchange.question,
        answer: exchange.response,
        isPending: false,
        browsePosition: index + 1,
      };
    }
    view.browseId = null;
  }

  const request = view.session.getRequest(view.requestId);
  if (request) return projectRequest(request, common);

  const exchange = view.session
    .getSnapshot()
    .exchanges.find((entry) => entry.id === view.requestId);
  return exchange
    ? {
        ...common,
        question: exchange.question,
        answer: exchange.response,
        isPending: false,
      }
    : null;
}

// 【補足】リクエストの結果（outcome）に応じて表示内容を作る。outcome が null の間は実行中で、
// ストリーミング中のテキストを表示する。outcome.kind は判別可能ユニオンなので switch で
// 分岐すると各 case 内で outcome の型が絞り込まれる。'cancelled' は表示を消すため null を返す。
function projectRequest(
  request: BtwRequest,
  common: Pick<
    BtwProps,
    'historyCount' | 'browsing' | 'ownRequestPending' | 'notice'
  >,
): BtwProps | null {
  const base = { ...common, question: request.question };
  const outcome = request.outcome;
  if (!outcome) {
    return {
      ...base,
      answer: request.streamingText,
      isPending: true,
      ...(request.retry ? { retryStatus: formatRetry(request.retry) } : {}),
    };
  }
  switch (outcome.kind) {
    case 'answered':
      return { ...base, answer: outcome.response, isPending: false };
    case 'tool-call':
      return {
        ...base,
        answer: formatBtwToolCallNotice(outcome.toolName),
        isPending: false,
      };
    case 'empty':
      return { ...base, answer: t('No response received.'), isPending: false };
    case 'unavailable':
      return {
        ...base,
        answer: t('No conversation context available for /btw'),
        isPending: false,
        isError: true,
      };
    case 'failed':
      return {
        ...base,
        answer: t('(API error: {{error}})', { error: outcome.error }),
        isPending: false,
        isError: true,
      };
    case 'cancelled':
      return null;
    default:
      return null;
  }
}

// 【補足】再試行状態を「理由 · retrying in N s · attempt a/m」形式の文字列にする。
// retryAt は絶対時刻なので、Date.now() との差から残り秒数を毎回計算する。
// 理由はエラーメッセージの 1 行目だけを使う。
function formatRetry(retry: NonNullable<BtwRequest['retry']>): string {
  const seconds = Math.max(0, Math.ceil((retry.retryAt - Date.now()) / 1000));
  return t(
    '{{reason}} · retrying in {{seconds}}s · attempt {{attempt}}/{{max}}',
    {
      reason: retry.message?.split('\n')[0] || t('API error'),
      seconds: String(seconds),
      attempt: String(retry.attempt),
      max: String(retry.maxRetries),
    },
  );
}
