/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LiveScreenFrame } from './screen-share';

// 【補足】このファイルの役割: 画面共有（screen share）中に、1 秒ごとに画面のフレームを取得して
// Live Voice の相手（リアルタイムモデル）へ送り続けるサンプラー。
// 呼び出し元: live/useLiveBrowserHost.ts（画面フィード開始時に sampleScreen() を呼び、戻り値を cancel として保持）。
// 引数:
// - grab: 現在の画面を 1 フレーム取得する非同期関数（live/screen-share.ts のフレーム取得）
// - canSend: 今送ってよいか（接続中か等）を返す
// - send: 取得した画像（文字列化された画像データ）を送る
// - onError: 取得失敗時の通知
// 戻り値: サンプリングを止める関数（停止用のクロージャ）。
export function sampleScreen(options: {
  grab: () => Promise<LiveScreenFrame>;
  canSend: () => boolean;
  send: (image: string) => void;
  onError: (error: unknown) => void;
}): () => void {
  let stopped = false;
  let busy = false;
  // 【補足】busy は「前回の grab がまだ終わっていない」ことを示すフラグ。
  // setInterval は前の非同期処理の完了を待たないため、これが無いと取得が重なって
  // フレームが溜まり、送信順が乱れたり負荷が増えたりする。
  const tick = async () => {
    if (stopped || busy || !options.canSend()) return;
    busy = true;
    try {
      const frame = await options.grab();
      // 【補足】await の間に停止・切断された可能性があるので、送信前にもう一度確認する。
      if (stopped || !options.canSend()) return;
      options.send(frame.image);
    } catch (error) {
      if (!stopped) options.onError(error);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), 1000);
  // 【補足】1 秒待たずに最初のフレームをすぐ送る。void は Promise を待たない（投げっぱなし）ことを明示する書き方。
  void tick();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
