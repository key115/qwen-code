/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { coreEvents } from '../utils/events.js';

/**
 * Manages the current active topic title and tactical intent for a session.
 * Hosted within the Config instance for session-scoping.
 *
 * 日本語
 * セッションの現在のトピックタイトル（会話の題名）と、当面の意図（tactical intent）を管理する。
 * セッション単位で扱うため Config インスタンスの中に保持される。
 *
 * 【補足】このファイルの役割: セッション名の唯一の更新窓口。
 * packages/harness/core/src/config/config.ts が `new TopicState(...)` で生成して保持する。
 * タイトルが変わると coreEvents（プロセス内イベントバス）に通知し、UI のタイトル表示や
 * セッション一覧の名前更新などの購読者に伝わる。
 */
export class TopicState {
  private activeTopicTitle?: string;
  private activeIntent?: string;

  /**
   * sessionId 以 getter 注入而非快照：/resume、/clear、fork 之后会话归属会换，
   * 快照会把标题变更打到旧会话上。发射时实时读取（与 config.ts 的 getSessionId
   * 归属门禁同理）。
   *
   * 日本語
   * sessionId はスナップショット（生成時の値のコピー）ではなく getter 関数として注入する。
   * /resume・/clear・fork の後はセッションの帰属先が変わるため、スナップショットだと
   * タイトル変更が古いセッションに対して通知されてしまう。イベント発行時に毎回その場で
   * 読み取る（config.ts の getSessionId による帰属ゲートと同じ考え方）。
   *
   * 【補足】`constructor(private readonly getSessionId: ...)` はパラメータプロパティという TS の
   * 省略記法で、引数をそのまま private readonly フィールドとして宣言・代入する
   * （Java でコンストラクタ引数を final フィールドに代入するのと同じ）。
   */
  constructor(private readonly getSessionId: () => string) {}

  /**
   * Sanitizes and sets the topic title and/or intent.
   *
   * A changed title is announced on {@link CoreEvent.SessionTitleChanged}. This
   * is the one choke point every naming path shares — `/rename`, the `SetTopic`
   * tool, hook-supplied titles, `--name` and session resume — so subscribers
   * that care about the session's identity subscribe here rather than to any
   * one of them.
   *
   * 日本語
   * トピックタイトルと意図（どちらか一方でも可）をサニタイズ（整形）して設定する。
   *
   * タイトルが変わった場合は {@link CoreEvent.SessionTitleChanged} で通知する。ここは
   * `/rename`、`SetTopic` ツール、フックから渡されたタイトル、`--name` 起動オプション、
   * セッション再開（resume）のすべての命名経路が通る唯一の関所（choke point）なので、
   * セッションの識別情報に関心がある購読者は個々の経路ではなくここを購読すればよい。
   *
   * 【補足】処理の流れ:
   * 1. 前後の空白を除き、改行（\r\n）は 1 つの空白に置き換える（タイトルを 1 行に保つ）
   * 2. 両方とも空なら何もせず false
   * 3. 空でない方だけ上書きする（undefined の方は前回値を保持）
   * 4. タイトルが実際に変わったときだけイベントを発行する（同じ値の再設定では通知しない）
   *
   * @returns true if the input was valid and set, false otherwise. （入力が有効で設定できれば true、そうでなければ false）
   */
  setTopic(title?: string, intent?: string): boolean {
    const sanitizedTitle = title?.trim().replace(/[\r\n]+/g, ' ');
    const sanitizedIntent = intent?.trim().replace(/[\r\n]+/g, ' ');

    if (!sanitizedTitle && !sanitizedIntent) return false;

    const titleChanged =
      !!sanitizedTitle && sanitizedTitle !== this.activeTopicTitle;

    if (sanitizedTitle) {
      this.activeTopicTitle = sanitizedTitle;
    }

    if (sanitizedIntent) {
      this.activeIntent = sanitizedIntent;
    }

    if (titleChanged) {
      coreEvents.emitSessionTitleChanged(this.getSessionId(), sanitizedTitle);
    }

    return true;
  }

  getTopic(): string | undefined {
    return this.activeTopicTitle;
  }

  getIntent(): string | undefined {
    return this.activeIntent;
  }

  // 【補足】タイトル・意図をクリアする（例: /clear で新しい会話を始めるとき）。イベントは発行しない。
  reset(): void {
    this.activeTopicTitle = undefined;
    this.activeIntent = undefined;
  }
}
