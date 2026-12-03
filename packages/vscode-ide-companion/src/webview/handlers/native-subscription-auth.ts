/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import * as vscode from 'vscode';
import { setTimeout as delay } from 'node:timers/promises';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { logger } from '../../utils/logger.js';

// 【補足】このファイルの役割: Qwen サブスクリプション（有料プラン）アカウントに対する
// 「ログアウト」「プランのアップグレード（料金プランページを開く）」を、VS Code ネイティブの
// QuickPick UI（画面上部に出る選択リスト）で実行する。
// - 呼び出し元: webview/providers/WebViewProvider.ts（runNativeSubscriptionAction を import）。
//   結果に応じて WebView へ 'authSignedOut' または 'authCancelled' を送る。
// - 通信相手: Qwen Code の daemon（バックグラウンドサーバー）。@qwen-code/sdk/daemon の
//   DaemonClient 経由でサブスクリプション設定の取得・サインアウトを行う。
// - 中断（AbortSignal）: 呼び出し元のワークスペース/セッションが変わったり、ユーザーが
//   QuickPick を閉じたりしたら、待ち中の処理をすべて打ち切る設計になっている。

// 【補足】QuickPick の 1 項目。VS Code 標準の項目（label/detail 等）に、選択時に
// 判定する value を足したもの。value が空文字の項目（見出し用の区切り線）は選択しても無視される。
interface Choice extends vscode.QuickPickItem {
  value: string;
}
// 【補足】runNativeSubscriptionAction の引数。
// - transport: DaemonClient のうち必要な 2 メソッドだけを取り出した型（Pick<T, K> は
//   T から K のプロパティだけを持つ型を作るユーティリティ型）。テストでモックしやすい。
// - signal: 呼び出し元が中断を伝えるための AbortSignal（Java の割り込み/キャンセルトークンに近い）
// - action: 'logout'（サインアウト）か 'upgrade'（プランページを開く）か（文字列リテラルのユニオン型）
// - isSubscriptionModel: 現在選択中のモデルがサブスクリプション用か確認する関数
export interface NativeSubscriptionActionOptions {
  transport: Pick<
    DaemonClient,
    'getSubscriptionConfig' | 'signOutSubscription'
  >;
  signal: AbortSignal;
  action: 'logout' | 'upgrade';
  isSubscriptionModel: () => Promise<boolean>;
}
// 【補足】結果の種類: サインアウト済み / プランページを開いた / 利用不可（未サインイン等）/ キャンセル。
export type NativeSubscriptionActionResult = {
  kind: 'signed-out' | 'upgrade-opened' | 'unavailable' | 'cancelled';
};

// 【補足】サブスクリプション操作の本体。引数はオブジェクトの分割代入で受け取り、
// `signal: ownerSignal` は「signal プロパティを ownerSignal という名前の変数で受ける」意味。
// 処理の流れ:
//   ■ logout の場合（UI は出さない）
//     1. daemon からサブスクリプション設定を取得し、有効・サインイン済み・サブスクモデル使用中か確認
//     2. 直前にもう一度設定を取り直して状態が変わっていないか再確認（確認中に別経路で
//        サインアウトされた等の競合を避ける）
//     3. signOutSubscription() を実行。ローカルのサインアウト後に「サーバー側のトークン失効
//        （revoke）」だけが失敗した場合は、ローカルは既にサインアウト済みなので警告ログで済ませる
//   ■ upgrade の場合（QuickPick を表示）
//     1. 状態確認 → 条件を満たさなければ「サインインしてください」を表示して unavailable
//     2. 再確認後、plansUrl（料金プランページ）をブラウザで開き「Done」を表示
//     3. 通信エラー時は「Retry」を表示し、ユーザーが選べば while ループで最初からやり直す
//        （429 等で retryAfterMs が返れば、その時間待ってから Retry を表示）
export async function runNativeSubscriptionAction({
  transport,
  signal: ownerSignal,
  action,
  isSubscriptionModel,
}: NativeSubscriptionActionOptions): Promise<NativeSubscriptionActionResult> {
  if (action === 'logout') {
    // 【補足】throwIfAborted() は、既に中断済みなら AbortError を投げる。await のたびに
    // 確認しているのは、待っている間に呼び出し元が中断した場合に以降の処理を進めないため。
    ownerSignal.throwIfAborted();
    const config = await transport.getSubscriptionConfig({
      signal: ownerSignal,
    });
    ownerSignal.throwIfAborted();
    if (!config.enabled || !config.signedIn || !(await isSubscriptionModel()))
      return { kind: 'unavailable' };
    const latest = await transport.getSubscriptionConfig({
      signal: ownerSignal,
    });
    ownerSignal.throwIfAborted();
    if (!latest.enabled || !latest.signedIn) return { kind: 'unavailable' };
    try {
      await transport.signOutSubscription();
    } catch (error) {
      if (
        (error as { body?: { errorStage?: string } })?.body?.errorStage !==
        'revoke'
      )
        throw error;
      logger.warn(
        '[QwenSubscription] Remote revocation failed after local sign-out',
      );
    }
    return { kind: ownerSignal.aborted ? 'cancelled' : 'signed-out' };
  }
  // 【補足】ここから upgrade の処理。中断要因は 2 つあるので AbortSignal.any() で 1 つにまとめる:
  //   - ownerSignal: 呼び出し元からの中断
  //   - lifetime: QuickPick が閉じられた（Esc やフォーカス外し等）ときの中断
  // どちらかが発火すれば signal が aborted になり、待機中の choose()/delay() が即座に終わる。
  const lifetime = new AbortController();
  const signal = AbortSignal.any([ownerSignal, lifetime.signal]);
  const picker = vscode.window.createQuickPick<Choice>();
  picker.title = 'Qwen';
  picker.placeholder = 'Filter options';
  picker.ignoreFocusOut = true;
  const hidden = picker.onDidHide(() => lifetime.abort());
  const abort = () => picker.hide();
  signal.addEventListener('abort', abort, { once: true });

  // 【補足】status(): 進行状況メッセージを区切り線（Separator）として表示し、ビジー表示にする。
  // 表示を書き換える前に中断済みかを確認し、閉じた後に UI を触らないようにしている。
  const status = (label: string) => {
    signal.throwIfAborted();
    picker.value = '';
    picker.items = [
      { label, kind: vscode.QuickPickItemKind.Separator, value: '' },
    ];
    picker.busy = true;
  };
  // 【補足】choose(): メッセージと選択肢 1 つ（Done / Retry）を表示し、ユーザーが選ぶまで待つ。
  // イベント（onDidAccept / abort）を Promise に変換するパターン:
  //   - 選択されたら resolve、中断されたら signal.reason で reject
  //   - どちらの場合も cleanup() でリスナーを外し、メモリリークや二重実行を防ぐ
  const choose = (label: string, item: Choice): Promise<void> => {
    status(label);
    picker.items = [...picker.items, item];
    picker.busy = false;
    return new Promise((resolve, reject) => {
      const accepted = picker.onDidAccept(() => {
        if (!picker.selectedItems[0]?.value) return;
        cleanup();
        resolve();
      });
      const cancelled = () => {
        cleanup();
        reject(signal.reason);
      };
      const cleanup = () => {
        accepted.dispose();
        signal.removeEventListener('abort', cancelled);
      };
      signal.addEventListener('abort', cancelled, { once: true });
    });
  };
  picker.show();
  try {
    while (!signal.aborted) {
      try {
        status('Checking your Qwen account…');
        const config = await transport.getSubscriptionConfig({ signal });
        signal.throwIfAborted();
        if (
          !config.enabled ||
          !config.signedIn ||
          !config.plansUrl ||
          !(await isSubscriptionModel())
        ) {
          await choose(
            'Sign in to Qwen and select a Qwen subscription model to use this command',
            {
              label: 'Done',
              value: 'done',
            },
          );
          return { kind: 'unavailable' };
        }
        const latest = await transport.getSubscriptionConfig({ signal });
        signal.throwIfAborted();
        if (!latest.enabled || !latest.signedIn || !latest.plansUrl)
          return { kind: 'unavailable' };
        status('Opening subscription plans…');
        if (!(await vscode.env.openExternal(vscode.Uri.parse(latest.plansUrl))))
          throw new Error('Unable to open the browser.');
        await choose('Qwen subscription plans opened in your browser', {
          label: 'Done',
          value: 'done',
        });
        return { kind: 'upgrade-opened' };
      } catch (error) {
        // 【補足】daemon 通信の失敗を処理する。中断によるエラーならそのまま外へ投げる。
        // それ以外はログ用に code（形式チェック済みの短い識別子のみ）と HTTP ステータスを取り出す。
        // code を正規表現で検証しているのは、サーバー由来の任意文字列をそのままログに
        // 残さないため【推測】。
        const failure = error as {
          body?: {
            code?: unknown;
            errorStage?: unknown;
            errorStatus?: unknown;
            retryAfterMs?: number;
          };
          status?: unknown;
        } | null;
        if (signal.aborted) throw error;
        const code =
          typeof failure?.body?.code === 'string' &&
          /^[a-z][a-z0-9_]{0,80}$/.test(failure.body.code)
            ? failure.body.code
            : undefined;
        const statusCode =
          typeof failure?.status === 'number'
            ? failure.status
            : typeof failure?.body?.errorStatus === 'number'
              ? failure.body.errorStatus
              : undefined;
        logger.warn('[QwenSubscription] Request failed', {
          code,
          status: statusCode,
          action,
        });
        const retryAfter = failure?.body?.retryAfterMs;
        if (retryAfter && retryAfter > 0) {
          status('Too many requests. Waiting before retry…');
          await delay(retryAfter, undefined, { signal });
        }
        await choose('Unable to open Qwen subscription plans', {
          label: 'Retry',
          value: 'retry',
          detail: `Check your connection and retry${statusCode ? ` (HTTP ${statusCode})` : ''}.`,
        });
      }
    }
  } catch (error) {
    // 【補足】中断（ユーザーが閉じた等）による例外は正常なキャンセル扱いとして握りつぶし、
    // 最後の return { kind: 'cancelled' } に進む。それ以外の例外は呼び出し元へ再送出する。
    // finally では必ずイベントリスナーを外し、QuickPick を閉じて破棄する。
    if (!signal.aborted) throw error;
  } finally {
    signal.removeEventListener('abort', abort);
    hidden.dispose();
    picker.hide();
    picker.dispose();
  }
  return { kind: 'cancelled' };
}
