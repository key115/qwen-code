// 【補足】このファイルの役割: サイドバーの行にポインターを乗せたとき、はみ出した長いタイトルを
// 横スクロール表示するアニメーション用の CSS 変数を計測・設定する。
// WebShellSidebar.tsx / WorkspaceSection.tsx / ArtifactPanel.tsx などの行コンポーネントの
// onMouseEnter / onFocus から呼ばれる。実際のアニメーションは CSS 側が変数を読んで行う。
// 【補足】スクロール速度（ピクセル/秒）。距離に関係なく一定速度で流れるよう、所要時間 = 距離 / 速度 で求める。
const TITLE_SCROLL_SPEED_PX_PER_S = 38;

/**
 * Measures the title inside `row` and refreshes the hover-scroll CSS
 * variables plus the overflow flag that gates the right-edge fade mask.
 * Rows call this on every pointer entry so a renamed or resized label never
 * animates with a stale distance.
 *
 * 日本語
 * `row` 内のタイトルを計測し、ホバー時スクロール用の CSS 変数と、右端のフェードマスクを
 * 有効にするかを決めるオーバーフローフラグを更新する。行はポインターが入るたびにこれを呼ぶので、
 * 名前変更やリサイズされたラベルが古い距離でアニメーションすることはない。
 *
 * 【補足】処理の流れ:
 * 1. [data-web-shell-session-title] 要素（表示枠）と、その最初の子（実テキストのラベル）を取得する。
 * 2. ラベルの全幅（scrollWidth）− 枠の幅（clientWidth）= はみ出し量を距離とする（負なら 0）。
 * 3. 距離と所要時間を CSS カスタムプロパティに書き込み、はみ出しがあれば data 属性を付ける。
 */
export function measureSessionTitleScroll(row: HTMLElement): void {
  const title = row.querySelector<HTMLElement>(
    '[data-web-shell-session-title]',
  );
  if (!title) return;
  const label = title.firstElementChild;
  const distance = Math.max(0, (label?.scrollWidth ?? 0) - title.clientWidth);
  title.style.setProperty('--session-title-scroll-distance', `${distance}px`);
  title.style.setProperty(
    '--session-title-scroll-duration',
    `${distance / TITLE_SCROLL_SPEED_PX_PER_S}s`,
  );
  title.toggleAttribute('data-web-shell-title-overflow', distance > 0);
}
