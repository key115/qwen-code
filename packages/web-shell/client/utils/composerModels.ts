/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Model IDs hidden from the composer's model picker — internal / duplicate
 * entries that must not be user-selectable. Shared by the main chat composer
 * (App) and the split-view pane composers (ChatPane) so both hide the same set.
 *
 * 日本語
 * 入力欄（composer）のモデル選択から隠すモデル ID。内部用・重複のエントリで、ユーザーが選べては
 * ならないもの。メインのチャット入力欄（App）と分割ビューの各ペインの入力欄（ChatPane）で共有し、
 * 両方が同じ集合を隠すようにしている。
 * 【補足】このファイルの役割: モデル選択 UI に何を表示し、何を隠し、いつ使用不可にするかの共通ポリシー。
 * 'coder-model(qwen-oauth)' は提供終了した組み込み OAuth のモデル（下の isDiscontinuedSettingsModel を参照）。
 */
export const HIDDEN_COMPOSER_MODEL_IDS = new Set(['coder-model(qwen-oauth)']);

/** Whether a model may appear in the composer's model picker. （そのモデルを入力欄のモデル選択に表示してよいか） */
export function isVisibleComposerModel(model: { id: string }): boolean {
  return !HIDDEN_COMPOSER_MODEL_IDS.has(model.id);
}

/**
 * Whether Settings ▸ Model must hide a row for the discontinued built-in OAuth
 * entry. Settings holds the structured form (`authType` on the provider, the
 * base id on the model), so it rebuilds the encoded id the composer hides by
 * and asks that shared policy instead of restating it at the call site.
 *
 * The row the session is actually running is deliberately kept, matching
 * `isDiscontinuedModel` in the VS Code webview, so a live qwen-oauth session
 * still lists its own model. `isCurrent` is the only usable signal for that:
 * the daemon's provider list skips runtime rows and hardcodes `isRuntime:
 * false`, so the runtime flag never marks the running model.
 *
 * 日本語
 * 設定 ▸ モデル 画面で、提供終了した組み込み OAuth エントリの行を隠すべきかを返す。設定画面は
 * 構造化された形（プロバイダー側に `authType`、モデル側に素の ID）で保持しているので、入力欄が隠す
 * 判定に使うエンコード済み ID を組み立て直し、呼び出し箇所で規則を書き直す代わりにその共通ポリシーに問い合わせる。
 *
 * セッションが実際に使っているモデルの行は意図的に残す。これは VS Code の webview の
 * `isDiscontinuedModel` と同じ扱いで、qwen-oauth のセッションが動いている間は自分のモデルを一覧に出し続ける。
 * それを判断できる信号は `isCurrent` だけである。デーモンのプロバイダー一覧はランタイムの行を飛ばし、
 * `isRuntime: false` を固定で返すので、ランタイムフラグが実行中のモデルを示すことはない。
 * 【補足】呼び出し元: components/messages/ModelManagementSection.tsx、ModelPreferencesSection.tsx。
 */
export function isDiscontinuedSettingsModel(
  provider: { authType: string },
  model: { baseModelId: string; isCurrent: boolean },
): boolean {
  return (
    !isVisibleComposerModel({
      id: `${model.baseModelId}(${provider.authType})`,
    }) && !model.isCurrent
  );
}

/**
 * Whether the model picker is unavailable for a fresh standalone draft: no
 * session attached yet and the hydrated catalog has no user-selectable
 * models. Shared by every picker entry point (composer toolbar, StatusBar
 * button, /model command) so the gates never drift apart.
 *
 * 日本語
 * 新規のスタンドアロン下書き（まだセッションに紐付いていない状態）で、モデル選択が使えないかを返す。
 * 条件は「セッション未接続」かつ「読み込み済みのモデル一覧にユーザーが選べるモデルが 1 つもない」こと。
 * すべてのモデル選択の入口（入力欄のツールバー、StatusBar のボタン、/model コマンド）で共有し、
 * 判定がずれないようにしている。【補足】呼び出し元: App.tsx。
 */
export function isStandaloneModelPickerUnavailable(input: {
  sessionId: string | null | undefined;
  sessionContextKind: string | undefined;
  models: readonly { id: string }[] | undefined;
}): boolean {
  return (
    !input.sessionId &&
    input.sessionContextKind === 'standalone' &&
    (input.models ?? []).filter(isVisibleComposerModel).length === 0
  );
}

export interface ComposerModelOption {
  id: string;
  label?: string;
  tooltip?: string;
  disabled?: boolean;
}

/**
 * Append host-injected unavailable models after the daemon-available list.
 * Available ids win. Empty, hidden, and duplicate injected ids are skipped.
 *
 * 日本語
 * デーモンが返した利用可能なモデル一覧の後ろに、ホストが注入した「利用できないモデル」を追加する。
 * 同じ ID があれば利用可能な方が優先される。注入された ID のうち、空・非表示対象・重複のものは飛ばす。
 * 【補足】利用できないモデルは disabled: true として返り、選択肢には出るが選べない
 * （型定義は client/unavailableModels.ts）。呼び出し元: components/ChatEditor.tsx。
 */
export function appendUnavailableComposerModels(
  available: readonly { id: string; label?: string }[],
  unavailable?: readonly { id: string; label?: string; tooltip?: string }[],
): ComposerModelOption[] {
  const seen = new Set<string>();
  const merged: ComposerModelOption[] = [];
  for (const model of available) {
    if (!model.id || seen.has(model.id)) continue;
    seen.add(model.id);
    merged.push({ id: model.id, label: model.label });
  }
  for (const model of unavailable ?? []) {
    const id = model.id.trim();
    if (!id || seen.has(id) || !isVisibleComposerModel({ id })) continue;
    seen.add(id);
    merged.push({
      id,
      label: model.label,
      tooltip: model.tooltip,
      disabled: true,
    });
  }
  return merged;
}
