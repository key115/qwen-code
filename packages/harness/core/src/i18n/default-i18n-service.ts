/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getQoderErrorText } from '../provider/qoder/qoderErrorText.js';
import type { UiLocale } from '../utils/locale.js';
import type {
  I18nCatalog,
  I18nSnapshot,
  I18nService,
  I18nUiState,
  MessageParams,
} from './i18n-service.js';
import { UiTextStore } from './ui-text-store.js';
import { formatMessage } from './message-format.js';

// 【補足】このファイルの役割: I18nService（UI 文言の多言語化サービス）の既定実装。
// ネットワークやファイルキャッシュを使わず、組み込みの文言と登録されたカタログだけで動く。
// 製品版ではこのクラスを継承し lookupDynamicText() 等を上書きして、サーバー配信の
// 動的テキストを返す実装に差し替える想定（【推測】protected メンバーが拡張ポイント）。
// 利用経路: i18n/index.ts の initializeI18nService()/getStaticI18nService() が生成し、
// UI 側は harness/cli/src/ui/i18n/I18nServiceContext.tsx などから get()/subscribe() を使う。

// 【補足】モデル選択画面などの「動的テキスト」の英語既定値。キーはドット区切りの名前空間。
const DEFAULT_TEXTS: Record<string, string> = {
  // Model descriptions
  // モデルの説明文
  'modelSelector.item.auto.markdownDescription':
    'Smartly select the optimal model, balancing performance and cost',
  'modelSelector.item.ultimate.markdownDescription':
    'Expert-level deep reasoning and thinking with peak output quality',
  'modelSelector.item.performance.markdownDescription':
    'Advanced reasoning with high output quality',
  'modelSelector.item.efficient.markdownDescription':
    'Standard reasoning at low cost',
  'modelSelector.item.lite.markdownDescription':
    'Basic reasoning available on Free (may be slower during peak hours)',
  'modelSelector.item.qmodel.markdownDescription': 'A custom model built on Qwen Code, delivers a better end-to-end coding experience.',
  'modelSelector.item.gmodel.markdownDescription':
    "Zhipu AI's latest flagship model, excels at complex systems engineering and long-horizon tasks",
  'modelSelector.item.kmodel.markdownDescription':
    "Kimi's latest model, excelling in multimodal understanding and complex task handling",
  'modelSelector.item.mmodel.markdownDescription':
    "MiniMax's latest Agentic model, combining speed, performance, and cost-efficiency",
  'modelSelector.item.q35model.markdownDescription':
    "Alibaba's latest model, delivering a comprehensive leap in reasoning capability, efficiency, and multimodal experience.",

  // Tags and labels
  // タグとラベル
  'modelSelector.tag.limited_time_free': 'Limited Time Free',
  'modelSelector.unsupport.image': 'Image input not supported',
  'modelSelector.newModels.header': 'New Models',
};

// 【補足】状態（ロケール・リビジョン等）はすべて UiTextStore に委譲し、このクラスは
// キーの種類に応じた振り分けとフォーマットを担当する。
/** Built-in texts only: no network, file cache or background tasks. （組み込み文言のみ: ネットワーク、ファイルキャッシュ、バックグラウンド処理は一切使わない） */
export class DefaultI18nService implements I18nService {
  protected readonly uiTexts = new UiTextStore();
  get locale() {
    return this.uiTexts.getSnapshot().locale;
  }
  get preference() {
    return this.uiTexts.getSnapshot().preference;
  }
  get dynamicContentEnabled() {
    return this.uiTexts.getSnapshot().dynamicContentEnabled;
  }
  get revision() {
    return this.uiTexts.getSnapshot().revision;
  }
  configureUi(state: I18nUiState): void {
    this.uiTexts.configureUi(state);
  }
  registerCatalog(catalog: I18nCatalog): void {
    this.uiTexts.registerCatalog(catalog);
  }
  // 【補足】キーの接頭辞で取得元を振り分ける:
  //   - 'modelSelector.' / 'quota.package.' → 動的テキスト（lookupDynamicText）
  //   - 'error.code.'                       → エラーコード用メッセージ
  //   - それ以外                             → 登録カタログ（UiTextStore）
  getTemplate(key: string): string {
    if (key.startsWith('modelSelector.') || key.startsWith('quota.package.'))
      return this.lookupDynamicText(key, this.locale);
    if (key.startsWith('error.code.')) return this.getErrorCodeMessage(key);
    return this.uiTexts.getTemplate(key);
  }
  // 【補足】get() の実体。テンプレートを取得し {name} 形式のプレースホルダーを params で埋める。
  // 動的テキストは Markdown 等をそのまま返すため置換しない。エラーコードは params.message を
  // 既定メッセージとして使う。
  private lookup(key: string, params?: MessageParams): string {
    if (key.startsWith('error.code.'))
      return this.getErrorCodeMessage(key, String(params?.['message'] ?? ''));
    const template = this.getTemplate(key);
    return key.startsWith('modelSelector.') || key.startsWith('quota.package.')
      ? template
      : formatMessage(template, params);
  }

  private queryRevision = -1;
  private query: I18nService['get'] = (key, params) => this.lookup(key, params);

  // 【補足】revision（文言・ロケールが変わるたびに増える番号）が変わったときだけ新しい関数を作る。
  // 関数の同一性（===）が「文言が変わったか」を表すので、React の useMemo/useCallback の依存配列に
  // `t = service.get` を入れておけば、言語切替時にだけ再計算・再描画される。
  // 毎回同じ関数だと変更を検知できず、毎回新しい関数だと無駄な再描画になる、その中間の工夫。
  /** A bound query for this revision, so React can memoize using the query itself. （リビジョンごとに束縛されたクエリ関数。React が関数そのものをメモ化のキーに使えるようにする） */
  get get(): I18nService['get'] {
    if (this.queryRevision !== this.revision) {
      this.queryRevision = this.revision;
      this.query = (key, params) => this.lookup(key, params);
    }
    return this.query;
  }
  // 【補足】日付・数値を現在のロケールで整形する（Intl は JS 標準の国際化 API。Java の
  // DateTimeFormatter / NumberFormat に相当）。アロー関数のプロパティなので this が固定され、
  // 分割代入で取り出して使っても安全。
  formatDate = (
    value: Date | number,
    options?: Intl.DateTimeFormatOptions,
  ): string => new Intl.DateTimeFormat(this.locale, options).format(value);
  formatNumber = (value: number, options?: Intl.NumberFormatOptions): string =>
    new Intl.NumberFormat(this.locale, options).format(value);

  // 【補足】既定実装では初期化処理は不要なので空。製品版実装ではキャッシュ読み込み等を行う。
  initSync(): void {}
  async init(): Promise<void> {}
  dispose(): void {
    this.uiTexts.dispose();
  }

  // 【補足】動的テキストの取得。既定実装はロケールを無視して英語の DEFAULT_TEXTS を返す
  // （無ければ空文字）。サブクラスで上書きする拡張ポイント。
  protected lookupDynamicText(key: string, _locale: UiLocale = 'en'): string {
    return DEFAULT_TEXTS[key] ?? '';
  }

  getModelDescription(modelKey: string, locale: UiLocale = 'en'): string {
    return this.lookupDynamicText(
      `modelSelector.item.${modelKey}.markdownDescription`,
      locale,
    );
  }

  // 【補足】説明文が空文字でなければ「説明あり」とみなす。
  hasModelDescription(modelKey: string, locale: UiLocale = 'en'): boolean {
    return this.getModelDescription(modelKey, locale) !== '';
  }

  async ensureLocale(_locale: UiLocale): Promise<void> {}
  subscribe(listener: () => void): () => void {
    return this.uiTexts.subscribe(listener);
  }
  getSnapshot(): I18nSnapshot {
    return this.uiTexts.getSnapshot();
  }

  // 【補足】エラーコード（数値 or 'error.code.xxx'）を表示用メッセージに変換する。
  // 既定実装で特別扱いするのはコード 122 だけで、それ以外は defaultMessage を返す。
  getErrorCodeMessage(
    code: string | number | undefined,
    defaultMessage = '',
  ): string {
    const text = code === undefined ? '' : String(code).trim();
    if (!text) return defaultMessage;
    const key = text.startsWith('error.code.') ? text : `error.code.${text}`;
    // Keep the existing fallback for callers that render legacy errors.
    // 旧形式のエラーを表示する呼び出し元のために、既存のフォールバックを残している。
    return key === 'error.code.122'
      ? (getQoderErrorText(122) ?? defaultMessage)
      : defaultMessage;
  }
}
