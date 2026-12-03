import { describe, expect, it } from 'vitest';
import {
  getComposerPlaceholderKey,
  getComposerPlaceholderState,
  shouldBlockComposerSubmit,
  shouldDisableComposerInput,
} from './composerInputState';

// 【補足】このファイルの役割: utils/composerInputState.ts の単体テスト。
// composer（チャットの入力欄）の状態を決める小さな純粋関数群を検証する:
// - shouldDisableComposerInput(): 権限承認待ちやプロンプト準備中は入力欄を編集不可にする。
// - getComposerPlaceholderKey() / getComposerPlaceholderState(): 入力欄のプレースホルダー文言
//   （i18n のキー）と、その意味上の状態（'idle' / 'processing'）を返す。
// - shouldBlockComposerSubmit(): 接続状態に応じて送信ボタンを止めるかを決める。
// 判定を UI コンポーネントから切り出して純粋関数にしているので、React を描画せずにテストできる。

describe('composer input state', () => {
  it('keeps the composer editable while idle', () => {
    // Catch-up no longer participates in the composer input state: the
    // function only takes approval/preparation flags, so this unit covers
    // the idle case (catch-up behaviour is guarded by App integration tests).
    //
    // 日本語
    // catch-up（再接続時に履歴を追いかけて読み込む処理）は、もう入力欄の状態判定に関与しない。
    // この関数は承認待ち/準備中のフラグだけを受け取るので、この単体テストはアイドル状態を扱う
    // （catch-up 中の挙動は App の結合テストで守られている）。
    expect(
      shouldDisableComposerInput({
        pendingApproval: false,
        isPreparingPrompt: false,
      }),
    ).toBe(false);
    expect(
      getComposerPlaceholderKey({
        isPreparingPrompt: false,
        isStreaming: false,
      }),
    ).toBe('editor.placeholder');
  });

  it('keeps disabling the composer for prompt preparation', () => {
    expect(
      shouldDisableComposerInput({
        pendingApproval: false,
        isPreparingPrompt: true,
      }),
    ).toBe(true);
    expect(
      getComposerPlaceholderKey({
        isPreparingPrompt: true,
        isStreaming: false,
      }),
    ).toBe('editor.processing');
  });

  it('shows processing placeholder while streaming', () => {
    expect(
      getComposerPlaceholderKey({
        isPreparingPrompt: false,
        isStreaming: true,
      }),
    ).toBe('editor.processing');
  });

  it('exposes the semantic placeholder state independently of i18n keys', () => {
    expect(
      getComposerPlaceholderState({
        isPreparingPrompt: false,
        isStreaming: false,
      }),
    ).toBe('idle');
    expect(
      getComposerPlaceholderState({
        isPreparingPrompt: true,
        isStreaming: true,
      }),
    ).toBe('processing');
    expect(
      getComposerPlaceholderState({
        isPreparingPrompt: false,
        isStreaming: true,
      }),
    ).toBe('processing');
  });

  it('still disables editing for pending approvals', () => {
    expect(
      shouldDisableComposerInput({
        pendingApproval: true,
        isPreparingPrompt: false,
      }),
    ).toBe(true);
  });

  // 【補足】送信を止めるのは「接続エラー」か「切断中かつセッション未作成」のときだけ。
  // 接続中（connecting）や接続済み（connected）なら、セッション未作成でも止めない。
  it('blocks submit only on error or a disconnected session without a session', () => {
    expect(
      shouldBlockComposerSubmit({
        connectionStatus: 'error',
        hasSession: true,
      }),
    ).toBe(true);
    expect(
      shouldBlockComposerSubmit({
        connectionStatus: 'disconnected',
        hasSession: false,
      }),
    ).toBe(true);
    expect(
      shouldBlockComposerSubmit({
        connectionStatus: 'connecting',
        hasSession: false,
      }),
    ).toBe(false);
    expect(
      shouldBlockComposerSubmit({
        connectionStatus: 'connected',
        hasSession: false,
      }),
    ).toBe(false);
  });

  it('allows a disconnected session with an existing session to submit', () => {
    // The prompt is submitted over HTTP and the SSE stream is rebuilt on
    // admission, so a down stream does not block sending.
    // （訳）プロンプトは HTTP で送信され、受理された時点で SSE（Server-Sent Events: サーバーから
    // ブラウザへの一方向ストリーム）が張り直される。だからストリームが切れていても送信は止めない。
    expect(
      shouldBlockComposerSubmit({
        connectionStatus: 'disconnected',
        hasSession: true,
      }),
    ).toBe(false);
  });
});
