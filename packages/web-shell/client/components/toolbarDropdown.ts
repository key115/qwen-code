// 【補足】このファイルの役割: Web Shell のチャット入力欄（ChatEditor）下部ツールバーの
// 表示制御に使う純粋関数（React に依存しない計算ロジック）をまとめたもの。
// - ドロップダウン（モデル選択・ワークスペース選択など）の検索フィルタ
// - ツールバー幅に応じて各チップの「ラベル付き表示」を出す/畳む判定（ヒステリシス付き）
// - モデル名ラベルが一時的に空になってもちらつかないようにする補完
// 主な呼び出し元: packages/web-shell/client/components/ChatEditor.tsx（useLayoutEffect 内の幅計算など）。
// テスト: 同ディレクトリの toolbarDropdown.test.ts。DOM 計測を含まないため単体テストしやすい設計。

// 【補足】ドロップダウン項目の最小形。id は一意キー、label は表示名、
// searchText は表示されないが検索対象に含めたい追加テキスト（例: 認証方式やプロバイダー名）。
// `?:` はオプショナルプロパティ（Java の @Nullable フィールドに近いが、キー自体が無くてもよい）。
export interface ToolbarDropdownItem {
  id: string;
  label: string;
  searchText?: string;
}

// 【補足】検索クエリで項目を絞り込む。前後空白を除き、ロケールを考慮した小文字化で
// 大文字小文字を無視した部分一致を行う。label と searchText を改行で連結した文字列を検索対象とするのは、
// 両者の境界をまたいだ誤マッチ（label 末尾 + searchText 先頭）を防ぐため【推測】。
// クエリが空なら全件のコピーを返す（呼び出し側が配列を変更しても元配列に影響しない）。
// ジェネリクス `<T extends ToolbarDropdownItem>` により、追加フィールドを持つ項目型をそのまま返せる
// （Java の `<T extends Item>` と同様の上限境界付き型パラメータ）。
export function filterToolbarDropdownItems<T extends ToolbarDropdownItem>(
  items: readonly T[],
  query: string,
): T[] {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return [...items];
  return items.filter((item) =>
    `${item.label}\n${item.searchText ?? ''}`
      .toLocaleLowerCase()
      .includes(normalized),
  );
}

// 【補足】利用可能幅 availableWidth に収まるよう、各項目のラベル表示可否（id → boolean）を決める。
// expansionWidth は「ラベル付き表示にしたときに増える幅」。手順:
// 1. ready が明示的に false の項目（例: モデル名が未確定）以外をいったんすべて表示扱いにする。
// 2. 表示中の項目の expansionWidth 合計を usedWidth として求める。
// 3. items の先頭から順に、収まるまで表示中の項目を非表示にして幅を減らす
//    （＝配列の先頭ほど優先度が低く、先に畳まれる）。
// 引数は分割代入（destructuring）でオブジェクトから取り出している（名前付き引数のように使える TS/JS の慣用）。
export function getToolbarItemVisibility({
  availableWidth,
  items,
}: {
  availableWidth: number;
  items: ReadonlyArray<{
    id: string;
    expansionWidth: number;
    ready?: boolean;
  }>;
}): Record<string, boolean> {
  const visibility = Object.fromEntries(
    items.map((item) => [item.id, item.ready !== false]),
  );
  let usedWidth = items.reduce(
    (total, item) => total + (visibility[item.id] ? item.expansionWidth : 0),
    0,
  );

  for (const item of items) {
    if (usedWidth <= availableWidth) break;
    if (!visibility[item.id]) continue;
    visibility[item.id] = false;
    usedWidth -= item.expansionWidth;
  }

  return visibility;
}

// 【補足】ヒステリシス（hysteresis）付きの表示判定。境界付近の幅で「展開 → 幅が増えて畳む →
// 幅が減って展開…」と表示が振動するのを防ぐ。
// - 現在表示中の項目: 通常の availableWidth で判定（収まらなくなったら畳む）。
// - 現在非表示の項目: availableWidth から expansionMargin を引いた、より厳しい条件で判定
//   （余裕があるときだけ展開する）。
// ChatEditor.tsx からは expansionMargin に items.length（項目ごとの 1px 丸め誤差分）が渡される。
export function getToolbarItemVisibilityWithHysteresis({
  availableWidth,
  items,
  currentVisibility,
  expansionMargin,
}: {
  availableWidth: number;
  items: ReadonlyArray<{
    id: string;
    expansionWidth: number;
    ready?: boolean;
  }>;
  currentVisibility: Readonly<Record<string, boolean>>;
  expansionMargin: number;
}): Record<string, boolean> {
  const collapseVisibility = getToolbarItemVisibility({
    availableWidth,
    items,
  });
  const expansionVisibility = getToolbarItemVisibility({
    availableWidth: Math.max(0, availableWidth - expansionMargin),
    items,
  });

  return Object.fromEntries(
    items.map((item) => [
      item.id,
      currentVisibility[item.id]
        ? collapseVisibility[item.id]
        : expansionVisibility[item.id],
    ]),
  );
}

// 【補足】ラベル展開に使える幅（予算）を計算する。leadingWidth（左側領域の現在幅）には
// 現在展開中のラベル分 currentExpansionWidth が含まれているため、それを引いて「ラベル無しの固定幅」を求め、
// ツールバー全幅から右側領域幅・固定幅・gap を差し引いた残りを返す。負にならないよう 0 で下限を取る。
export function getToolbarExpansionBudget({
  toolbarWidth,
  leadingWidth,
  rightWidth,
  currentExpansionWidth,
  gap,
}: {
  toolbarWidth: number;
  leadingWidth: number;
  rightWidth: number;
  currentExpansionWidth: number;
  gap: number;
}): number {
  const fixedLeadingWidth = Math.max(0, leadingWidth - currentExpansionWidth);
  return Math.max(0, toolbarWidth - rightWidth - fixedLeadingWidth - gap);
}

// 【補足】ツールバーに表示するモデル名ラベルを決める。currentModelLabel がモデル切替中などで
// 一時的に空文字になっても、直前に確定したラベル（lastConfirmedModelLabel）を表示し続けてちらつきを防ぐ。
// `||` は空文字も偽とみなすため、空文字のときに前回値へフォールバックする（`??` だと空文字は採用されてしまう）。
// 戻り値の nextConfirmedModelLabel を呼び出し側（ChatEditor.tsx）が保持し、次回の lastConfirmedModelLabel に渡す。
// modelLabelReady は getToolbarItemVisibility() の ready として使われ、ラベル未確定時はチップを展開しない。
export function resolveToolbarModelLabel({
  currentModelLabel,
  lastConfirmedModelLabel,
}: {
  currentModelLabel: string;
  lastConfirmedModelLabel: string;
}): {
  modelLabel: string;
  modelLabelReady: boolean;
  nextConfirmedModelLabel: string;
} {
  const nextConfirmedModelLabel = currentModelLabel || lastConfirmedModelLabel;
  return {
    modelLabel: nextConfirmedModelLabel,
    modelLabelReady: Boolean(nextConfirmedModelLabel),
    nextConfirmedModelLabel,
  };
}
