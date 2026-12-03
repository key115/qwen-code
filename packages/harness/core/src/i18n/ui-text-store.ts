/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runLogger } from '../utils/runLogger.js';
import type {
  I18nCatalog,
  DynamicTextSnapshot,
  I18nSnapshot,
  I18nUiState,
} from './i18n-service.js';

// 【補足】このファイルの役割: I18nService の内部状態（現在のロケール・辞書・リビジョン）を持つ
// 小さな「外部ストア」。React の useSyncExternalStore が要求する subscribe / getSnapshot を提供し、
// 状態が変わると revision を +1 したスナップショットを作り直してリスナーに通知する。
// 利用元: default-i18n-service.ts の DefaultI18nService（uiTexts フィールド）。

/** Instance-owned dictionary and the single revision observed by UI consumers. （インスタンスが所有する辞書と、UI 側が監視する単一のリビジョン番号） */
export class UiTextStore {
  private catalog: I18nCatalog | undefined;
  private readonly listeners = new Set<() => void>();
  private snapshot: I18nSnapshot = Object.freeze({
    locale: 'en',
    preference: 'en',
    dynamicContentEnabled: true,
    revision: 0,
    version: '',
    namespace: '',
    availableLocales: Object.freeze([]),
  });

  // 【補足】useSyncExternalStore は「状態が変わっていなければ同じオブジェクトを返す」ことを要求する。
  // 変更時だけ publish() で新しい凍結オブジェクトに差し替えるので、この条件を満たす。
  getSnapshot = (): I18nSnapshot => this.snapshot;
  // 【補足】リスナー登録。戻り値は登録解除関数（React の購読解除にそのまま使える）。
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  // 【補足】スナップショットを patch で更新し revision を進め、全リスナーに通知する。
  // [...this.listeners] でコピーしてから回すのは、通知中に購読解除されても反復が壊れないようにするため。
  // 1 つのリスナーの例外で他への通知が止まらないよう、個別に try/catch している。
  private publish(patch: Partial<I18nSnapshot> = {}): void {
    this.snapshot = Object.freeze({
      ...this.snapshot,
      ...patch,
      revision: this.snapshot.revision + 1,
    });
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch (error) {
        runLogger.warn('I18n text listener failed:', error);
      }
    }
  }

  // 【補足】言語状態が実際に変わったときだけ publish する（無駄な再描画を防ぐ）。
  configureUi(state: I18nUiState): void {
    if (
      state.locale === this.snapshot.locale &&
      state.preference === this.snapshot.preference &&
      state.dynamicContentEnabled === this.snapshot.dynamicContentEnabled
    )
      return;
    this.publish(state);
  }

  registerCatalog(catalog: I18nCatalog): void {
    if (this.catalog === catalog) return;
    this.catalog = catalog;
    this.publish();
  }

  // 【補足】カタログが無い・キーが見つからない場合はキー文字列そのものを返す（翻訳漏れが画面で分かる）。
  getTemplate(key: string): string {
    return this.catalog?.getTemplate(key, this.snapshot.locale) ?? key;
  }

  // 【補足】動的テキスト（サーバー配信）のメタ情報を更新する。notify=false なら revision を
  // 進めず通知もしない（初期化中など、UI に知らせる必要がない更新用）。
  // Omit<T, 'revision'> は「T から revision を除いた型」を作るユーティリティ型。
  setDynamicMetadata(
    metadata: Omit<DynamicTextSnapshot, 'revision'>,
    notify = true,
  ): void {
    const patch = {
      ...metadata,
      availableLocales: Object.freeze([...metadata.availableLocales]),
    };
    if (notify) this.publish(patch);
    else this.snapshot = Object.freeze({ ...this.snapshot, ...patch });
  }

  dispose(): void {
    this.listeners.clear();
    this.catalog = undefined;
  }
}
