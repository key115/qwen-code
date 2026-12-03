/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Source of an injection into the model conversation.
 * - `user_steering`: Interactive guidance from the user (gated on model steering).
 *
 * Background completion notifications are no longer routed through InjectionService;
 * they flow through messageQueueManager instead.
 *
 * 日本語
 * モデルとの会話へ差し込まれる「注入（injection）」の発生源。
 * - `user_steering`: ユーザーからの対話的な誘導（モデルステアリング機能が有効なときのみ）。
 *
 * バックグラウンド処理の完了通知は、もう InjectionService を経由しない。
 * 代わりに messageQueueManager を通って流れる。
 *
 * 【補足】このファイルの役割: エージェントがツール実行などで動いている最中に、ユーザーが
 * 追加で入力した指示（ステアリング = 舵取り）を受け取り、次にモデルへ送る会話に差し込めるよう
 * 保持・通知するサービス。packages/harness/core/src/config/config.ts が
 * `new InjectionService(...)` で生成し、Config 経由で利用される。
 */

import { runLogger } from '../utils/runLogger.js';

// 【補足】文字列リテラルのユニオン型。現状は 1 種類だが、発生源が増えたら `| 'xxx'` で追加する想定。
export type InjectionSource = 'user_steering';

/**
 * Typed listener that receives both the injection text and its source.
 *
 * 日本語
 * 注入テキストとその発生源の両方を受け取る、型付きのリスナー（コールバック関数の型）。
 */
export type InjectionListener = (text: string, source: InjectionSource) => void;

/**
 * Service for managing injections into the model conversation.
 *
 * Multiple sources (user steering, background execution completions, etc.)
 * can feed into this service. Consumers register listeners via
 * {@link onInjection} to receive injections with source information.
 *
 * 日本語
 * モデルとの会話への注入を管理するサービス。
 *
 * 複数の発生源（ユーザーのステアリング、バックグラウンド実行の完了など）がこのサービスに
 * 注入を送り込める。利用側は {@link onInjection} でリスナーを登録し、発生源情報付きで注入を受け取る。
 * 【注意: 実装との差異】「バックグラウンド実行の完了」も発生源として挙げられているが、
 * ファイル冒頭のコメントと InjectionSource 型のとおり、現在の発生源は user_steering のみ。
 *
 * 【補足】仕組みはシンプルなオブザーバーパターン（Java の Listener 登録と同じ）:
 * 1. addInjection() で注入を履歴（injections 配列）に追加し、登録済みリスナー全員に同期的に通知
 * 2. 利用側は getLatestInjectionIndex() で「どこまで読んだか」を覚えておき、
 *    getInjectionsAfter(index) で差分だけを取り出す
 * 3. clear() で履歴を空にする（新しい会話の開始時など）
 */
export class InjectionService {
  private readonly injections: Array<{
    text: string;
    source: InjectionSource;
    timestamp: number;
  }> = [];
  private readonly injectionListeners: Set<InjectionListener> = new Set();

  // 【補足】isEnabled は「モデルステアリング機能が有効か」を返す関数。値ではなく関数で受けるのは、
  // 設定が実行中に変わっても常に最新の状態を参照するため。
  constructor(private readonly isEnabled: () => boolean) {}

  /**
   * Adds an injection from any source.
   *
   * `user_steering` injections are gated on model steering being enabled.
   *
   * 日本語
   * 任意の発生源からの注入を追加する。
   *
   * `user_steering` の注入は、モデルステアリングが有効なときだけ受け付ける。
   *
   * 【補足】空白だけのテキストは無視する。リスナーが例外を投げても他のリスナーへの通知や
   * 呼び出し元の処理を止めないよう、個別に try/catch して警告ログだけ出す。
   */
  addInjection(text: string, source: InjectionSource): void {
    if (source === 'user_steering' && !this.isEnabled()) {
      return;
    }
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      return;
    }
    this.injections.push({ text: trimmed, source, timestamp: Date.now() });

    for (const listener of this.injectionListeners) {
      try {
        listener(trimmed, source);
      } catch (error) {
        runLogger.warn(
          `Injection listener failed for source "${source}": ${error}`,
        );
      }
    }
  }

  /**
   * Registers a listener for injections from any source.
   *
   * 日本語
   * 任意の発生源からの注入を受け取るリスナーを登録する（Set なので同じ関数の二重登録は 1 つにまとまる）。
   */
  onInjection(listener: InjectionListener): void {
    this.injectionListeners.add(listener);
  }

  /**
   * Unregisters an injection listener.
   *
   * 日本語
   * 注入リスナーの登録を解除する（登録時と同じ関数参照を渡す必要がある）。
   */
  offInjection(listener: InjectionListener): void {
    this.injectionListeners.delete(listener);
  }

  /**
   * Returns collected injection texts, optionally filtered by source.
   *
   * 日本語
   * これまでに集めた注入テキストを返す。source を指定するとその発生源のものだけに絞り込む。
   */
  getInjections(source?: InjectionSource): string[] {
    const items = source
      ? this.injections.filter((h) => h.source === source)
      : this.injections;
    return items.map((h) => h.text);
  }

  /**
   * Returns injection texts added after a specific index, optionally filtered by source.
   *
   * 日本語
   * 指定インデックスより後に追加された注入テキストを返す。source で発生源を絞り込める。
   * 【補足】index は getLatestInjectionIndex() で得た「既読位置」で、その位置自体は含まない。
   * 負の値（-1 = まだ何も読んでいない）なら全件を返す。
   */
  getInjectionsAfter(index: number, source?: InjectionSource): string[] {
    if (index < 0) {
      return this.getInjections(source);
    }
    const items = this.injections.slice(index + 1);
    const filtered = source ? items.filter((h) => h.source === source) : items;
    return filtered.map((h) => h.text);
  }

  /**
   * Returns the index of the latest injection.
   *
   * 日本語
   * 最新の注入のインデックスを返す（1 件も無ければ -1）。
   */
  getLatestInjectionIndex(): number {
    return this.injections.length - 1;
  }

  /**
   * Clears all collected injections.
   *
   * 日本語
   * 集めた注入をすべて消去する。
   * 【補足】`length = 0` は配列を作り直さずに中身を空にする JS の慣用句（readonly 参照のまま空にできる）。
   * リスナー登録は消さない。
   */
  clear(): void {
    this.injections.length = 0;
  }
}
