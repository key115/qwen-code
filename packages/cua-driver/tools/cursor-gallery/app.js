// 【補足】このファイルの役割: カーソルギャラリー（cursor gallery）のブラウザ側スクリプト。
// cua-driver が画面操作中に表示する「エージェントカーソル」（Rust の cursor-overlay が描画する
// cua.default テーマ）の全アニメーションを、メンテナーが一覧・確認するためのプレビューページを組み立てる。
// - 同じディレクトリの index.html から読み込まれ、DOM（styles.css でスタイル付け）にカードを追加する。
// - 再生する動画 ./generated/{actions,previews}/*.webm は
//   packages/cua-driver/scripts/cursor-gallery.sh の export_assets() が
//   Rust の export_gallery_frames で PNG フレームを出力 → ffmpeg で webm 化して生成する（コミットはされない）。
// - capture-gallery.mjs（ドキュメント用 GIF の撮影）は、このページが設定する
//   data-gallery-video-count 属性や .cursor-video 要素を前提に動く。
// ビルド不要の素の JavaScript（バンドラーや TypeScript を通さない）として書かれている。

// 【補足】アクション（カーソルが表す操作種別）の定義。各要素は [id, 表示名, 説明] のタプル配列。
// id は webm のファイル名（./generated/actions/<id>.webm）やプレビュー状態名の一部として使われる。
// Java でいう enum の代わりに「配列の配列」で表しており、分割代入（[id, label] = ...）で取り出す。
const actions = [
  ['idle', 'Idle', 'Waiting between actions'],
  ['observe', 'Observe', 'Reading the screen or interface'],
  ['click', 'Click', 'Clicking or selecting an element'],
  ['drag', 'Drag', 'Dragging an element or selection'],
  ['scroll', 'Scroll', 'Scrolling through content'],
  ['text', 'Text', 'Typing or filling text'],
  ['key', 'Key', 'Pressing a key or shortcut'],
  ['navigate', 'Navigate', 'Moving, navigating, or changing tabs'],
  ['app', 'App', 'Managing an application or window'],
  ['transfer', 'Transfer', 'Uploading, downloading, copying, or moving files'],
  ['record', 'Record', 'Recording or replaying a trajectory'],
  ['system', 'System', 'Managing sessions, permissions, or configuration'],
];

// 【補足】入力の届け方（delivery）の選択肢。[id, 表示名]。
// background = ユーザーの前面ウィンドウを奪わずにバックグラウンドで入力を送る方式、
// foreground = 対象ウィンドウを前面化して入力する方式【推測: cua-driver の入力配送モードに対応】。
// カーソルのバッジ内では「塗りつぶし（filled）」のチップとして表示される。
const deliveries = [
  ['none', 'None'],
  ['background', 'Background'],
  ['foreground', 'Foreground'],
];

// 【補足】操作対象の特定方法（target）の選択肢。[id, 表示名]。
// ax = アクセシビリティツリー（Accessibility API）経由、pixel = 画面座標、browser = ブラウザ、
// desktop = デスクトップ全体。バッジ内では「枠線のみ（outlined）」のチップとして表示される。
const targets = [
  ['none', 'None'],
  ['ax', 'AX'],
  ['pixel', 'Pixel'],
  ['browser', 'Browser'],
  ['desktop', 'Desktop'],
];

// 【補足】delivery × target の全組み合わせ（3 × 5 = 15 通り）を作る。
// flatMap は「各要素を配列に変換して 1 段平坦化する」メソッド（Java の Stream.flatMap 相当）。
// 例: [{ delivery: 'none', target: 'none' }, { delivery: 'none', target: 'ax' }, ...]
// README の「fifteen badge context states」はこの 15 通りのこと。
const contexts = deliveries.flatMap(([delivery]) =>
  targets.map(([target]) => ({ delivery, target })),
);
// 【補足】カード背景の色調。'mixed' モードではカードの index 順にこの 3 色を循環させる。
const tones = ['light', 'dark', 'blue'];
// 【補足】ページ全体の状態（モジュールスコープの可変変数）。
// playing: 全動画を再生中か / backgroundMode: 背景トグルの現在値（dark / mixed / light / blue）。
let playing = true;
let backgroundMode = 'dark';

// 【補足】[id, label, ...] 形式の選択肢配列から、id に対応する表示名を返す。
// 見つからなければ id をそのまま返す。?.[1] は「見つかった場合だけ 2 番目の要素を取る」
// オプショナルチェーン、?? は null/undefined のときだけ右辺を使う演算子。
function labelFor(options, value) {
  return options.find(([id]) => id === value)?.[1] ?? value;
}

// 【補足】プレビュー状態のキー文字列を作る（例: 'click--background--ax'）。
// Rust 側 export_gallery_frames が出力するディレクトリ名・webm ファイル名と一致させる必要がある。
// 一致しないと previewPath() の動画が 404 になり、プレビューが表示されない。
function previewState(action, delivery, target) {
  return `${action}--${delivery}--${target}`;
}

function previewPath(action, delivery, target) {
  return `./generated/previews/${previewState(action, delivery, target)}.webm`;
}

// 【補足】delivery/target の組み合わせを人が読む見出しに変換する。
// 両方 none → 'Session only'、片方だけ none → 'Background only' / 'AX only'、
// 両方あり → 'Background + AX' のように表示する。
function contextLabel(delivery, target) {
  if (delivery === 'none' && target === 'none') return 'Session only';
  if (target === 'none') return `${labelFor(deliveries, delivery)} only`;
  if (delivery === 'none') return `${labelFor(targets, target)} only`;
  return `${labelFor(deliveries, delivery)} + ${labelFor(targets, target)}`;
}

// 【補足】コンテキストカードの説明文。どのチップ（塗りつぶし = delivery、枠線 = target）が
// バッジに出るかを示す。
function contextDescription(delivery, target) {
  if (delivery === 'none' && target === 'none') return 'No execution-context chips';
  if (target === 'none') return 'Filled delivery chip';
  if (delivery === 'none') return 'Outlined target chip';
  return 'Filled delivery · outlined target';
}

// 【補足】アクション 1 種類分のカード（<article> 要素）を生成する。
// 引数の [id, label, description] は actions の 1 要素を分割代入で受け取っている。
// - card-<tone> クラスで背景色調を付け、data-index は後で updateCardTones() が色を振り直すのに使う。
// - <video> の data-group / data-state は capture-gallery.mjs が PNG フレームの URL を組み立てるのに使う。
// - autoplay loop muted playsinline: ブラウザの自動再生制限を避けるため無音でループ再生する。
// innerHTML に値を埋め込んでいるが、値はこのファイル内の固定定義だけなので XSS の心配はない。
function actionCard([id, label, description], index) {
  const article = document.createElement('article');
  article.className = `state-card gallery-card card-${tones[index % tones.length]}`;
  article.tabIndex = 0;
  article.dataset.index = String(index);
  article.innerHTML = `
    <div class="demo">
      <video class="cursor-video" src="./generated/actions/${id}.webm"
        data-group="actions" data-state="${id}"
        autoplay loop muted playsinline aria-hidden="true"></video>
    </div>
    <div class="card-copy">
      <h3>${label}</h3>
      <p>${description}</p>
    </div>
  `;
  return article;
}

// 【補足】delivery/target の組み合わせ 1 つ分のカードを生成する。
// アクションは 'observe' に固定し、バッジ部分（チップの出方）の違いだけを比較できるようにしている。
// 動画は ./generated/previews/observe--<delivery>--<target>.webm を参照する。
function contextCard({ delivery, target }, index) {
  const state = previewState('observe', delivery, target);
  const article = document.createElement('article');
  article.className = `state-card context-card gallery-card card-${tones[index % tones.length]}`;
  article.tabIndex = 0;
  article.dataset.index = String(index);
  article.innerHTML = `
    <div class="demo">
      <video class="cursor-video" src="${previewPath('observe', delivery, target)}"
        data-group="previews" data-state="${state}"
        autoplay loop muted playsinline aria-hidden="true"></video>
    </div>
    <div class="card-copy">
      <h3>${contextLabel(delivery, target)}</h3>
      <p>${contextDescription(delivery, target)}</p>
    </div>
  `;
  return article;
}

// 【補足】ページ上の全カーソル動画（カード + 上部のランタイムプレビュー）を配列で返す。
// querySelectorAll は NodeList を返すので、スプレッド構文 [...] で通常の配列に変換している。
function videos() {
  return [...document.querySelectorAll('.cursor-video')];
}

function selectedSpeed() {
  return Number(document.querySelector('#speed').value);
}

// 【補足】現在の速度設定と再生/一時停止状態を 1 つの動画に適用する。
// video.play() は Promise を返し、自動再生がブロックされると reject される。
// ここではエラーを握りつぶし（catch(() => {})）、void で「戻り値の Promise を待たない」ことを明示している。
// 無いと未処理の Promise 拒否（unhandled rejection）がコンソールに出続ける。
function playAtCurrentSettings(video) {
  video.playbackRate = selectedSpeed();
  if (playing) void video.play().catch(() => {});
  else video.pause();
}

// 【補足】ページ上部の「ランタイムプレビュー（構成ツール）」を、3 つのセレクト
// （#preview-action / #preview-delivery / #preview-target）の選択値に合わせて更新する。
// 手順:
//   1. 選択値から表示名・状態キー・動画パスを求める。
//   2. 見出し・組み合わせ表示・アナトミー（カーソルの構成要素説明）欄のテキストを書き換える。
//   3. 動画の src が変わったときだけ差し替えて load() する（同じ動画の無駄な再読み込みを防ぐ）。
//   4. 現在の再生設定（速度・再生/停止）を適用する。
// セレクト変更時（ファイル末尾のイベント登録）と初回 render() から呼ばれる。
function updateRuntimePreview() {
  const action = document.querySelector('#preview-action').value;
  const delivery = document.querySelector('#preview-delivery').value;
  const target = document.querySelector('#preview-target').value;
  const actionLabel = labelFor(actions, action);
  const deliveryLabel = labelFor(deliveries, delivery);
  const targetLabel = labelFor(targets, target);
  const context = contextLabel(delivery, target);
  const state = previewState(action, delivery, target);
  const video = document.querySelector('#runtime-preview');
  const nextPath = previewPath(action, delivery, target);

  document.querySelector('#runtime-combination').textContent =
    `${actionLabel} · ${deliveryLabel} · ${targetLabel}`;
  document.querySelector('#runtime-preview-title').textContent = `${actionLabel} · ${context}`;
  document.querySelector('#anatomy-action').textContent = `${actionLabel} animation`;
  document.querySelector('#anatomy-delivery').textContent =
    delivery === 'none' ? 'No delivery chip' : `Filled ${deliveryLabel.toLowerCase()} chip`;
  document.querySelector('#anatomy-target').textContent =
    target === 'none' ? 'No target chip' : `Outlined ${targetLabel.toLowerCase()} chip`;
  video.dataset.state = state;
  video.setAttribute('aria-label', `${actionLabel} cursor with ${context.toLowerCase()}`);

  if (video.getAttribute('src') !== nextPath) {
    video.setAttribute('src', nextPath);
    video.load();
  }
  playAtCurrentSettings(video);
}

// 【補足】全カードの背景色調クラスを backgroundMode に合わせて付け直す。
// 'mixed' のときはカードの data-index で light/dark/blue を循環させ、
// それ以外のときは全カードを同じ色調（例: card-dark）にする。
// カーソルがどの背景色でも視認できるかを確認するための機能。
function updateCardTones() {
  document.querySelectorAll('.gallery-card').forEach((element) => {
    element.classList.remove('card-light', 'card-dark', 'card-blue');
    const index = Number(element.dataset.index);
    const tone = backgroundMode === 'mixed' ? tones[index % tones.length] : backgroundMode;
    element.classList.add(`card-${tone}`);
  });
}

// 【補足】ページの初期描画。ファイル末尾で 1 回だけ呼ばれる。
//   1. アクション選択セレクトに選択肢を追加（初期選択は 'observe'）。
//   2. コンテキスト 15 枚、アクション 12 枚のカードをそれぞれのグリッドに追加。
//   3. 色調とランタイムプレビューを初期化。
//   4. <html> 要素に data-gallery-video-count（動画の総数）を設定する。
//      capture-gallery.mjs はこの値と実際の動画数・読み込み状態を比べて「準備完了」を判定する。
function render() {
  const actionSelect = document.querySelector('#preview-action');
  actions.forEach(([id, label]) => {
    const option = document.createElement('option');
    option.value = id;
    option.textContent = label;
    option.selected = id === 'observe';
    actionSelect.append(option);
  });

  const contextGrid = document.querySelector('#contexts-grid');
  contexts.forEach((context, index) => contextGrid.append(contextCard(context, index)));

  const actionGrid = document.querySelector('#actions-grid');
  actions.forEach((state, index) => actionGrid.append(actionCard(state, index)));

  updateCardTones();
  updateRuntimePreview();
  document.documentElement.dataset.galleryVideoCount = String(videos().length);
}

// 【補足】以下はツールバーのボタン・セレクトへのイベント登録。
// 再生/一時停止の切り替え: playing を反転し、ボタン表示を変えて全動画に反映する。
// event.currentTarget はリスナーを登録した要素（ここではボタン）を指す。
document.querySelector('#play-toggle').addEventListener('click', (event) => {
  playing = !playing;
  event.currentTarget.textContent = playing ? 'Pause' : 'Play';
  videos().forEach(playAtCurrentSettings);
});

// 【補足】リプレイ: 全動画を先頭に戻して再生し直す（アニメーションの開始タイミングを揃えて比較するため）。
document.querySelector('#replay').addEventListener('click', () => {
  videos().forEach((video) => {
    video.currentTime = 0;
    playAtCurrentSettings(video);
  });
});

// 【補足】再生速度の変更を全動画に反映する（スロー再生で細部を確認するため）。
document.querySelector('#speed').addEventListener('change', () => {
  videos().forEach(playAtCurrentSettings);
});

// 【補足】背景トグル: クリックごとに dark → mixed → light → blue → dark ... と循環させる。
// 剰余（%）で末尾から先頭に戻している。'blue' のボタン表示は 'Brand'。
document.querySelector('#background-toggle').addEventListener('click', (event) => {
  const options = ['dark', 'mixed', 'light', 'blue'];
  const labels = { dark: 'Dark', mixed: 'Mixed', light: 'Light', blue: 'Brand' };
  backgroundMode = options[(options.indexOf(backgroundMode) + 1) % options.length];
  event.currentTarget.textContent = labels[backgroundMode];
  updateCardTones();
});

// 【補足】ランタイムプレビューの 3 つのセレクトのどれが変わってもプレビューを更新する。
document.querySelectorAll('.preview-controls select').forEach((select) => {
  select.addEventListener('change', updateRuntimePreview);
});

render();
