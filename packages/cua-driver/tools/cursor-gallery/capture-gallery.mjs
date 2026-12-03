// 【補足】このファイルの役割: カーソルギャラリーのページをヘッドレス Chrome で表示し、
// アクションアニメーション一覧の領域をフレームごとに PNG で撮影する Node.js スクリプト。
// packages/cua-driver/scripts/cursor-gallery.sh の export_docs() から
//   node --experimental-websocket capture-gallery.mjs <出力ディレクトリ>
// として呼ばれ、出力された PNG 連番はその後 ffmpeg でドキュメント用 GIF
// （docs/public/img/cua-driver/cursor-themes/action-animations.gif）に変換される。
// Puppeteer などのライブラリを使わず、Chrome DevTools Protocol（CDP）を WebSocket で直接叩いている。
// 動画の再生タイミングに依存せず決定的（deterministic）な画像にするため、<video> を <img> に置き換え、
// Rust が出力した PNG フレームを 1 枚ずつ差し込んで撮影する。
// トップレベル await（モジュール直下での await）を使っているので ESM（.mjs）である必要がある。
import fs from 'node:fs/promises';
import path from 'node:path';

// 【補足】接続先・URL は環境変数で上書き可能（cursor-gallery.sh が空きポートを割り当てて渡す）。
// endpoint: Chrome のリモートデバッグ（--remote-debugging-port）の HTTP エンドポイント。
// pageUrl: ギャラリーページ（index.html）の URL。
// frameUrlRoot: Rust の export_gallery_frames が出力した PNG フレーム群のルート URL。
// fps / duration: 出力 GIF のフレームレート（15fps）と長さ（4 秒）→ 合計 60 フレームを撮影する。
const endpoint = process.env.CDP_ENDPOINT ?? 'http://127.0.0.1:9229';
const pageUrl = process.env.PAGE_URL ?? 'http://127.0.0.1:3001/';
const frameUrlRoot =
  process.env.FRAME_URL_ROOT ?? 'http://127.0.0.1:3001/target/cursor-gallery/renderer-frames';
const outputRoot = process.argv[2];
const fps = 15;
const duration = 4;

// 【補足】出力先引数が無い、またはグローバルな WebSocket が無い（古い Node.js で
// --experimental-websocket を付けずに実行した）場合は使い方を示して終了する。
if (!outputRoot || typeof WebSocket === 'undefined') {
  throw new Error('usage: node --experimental-websocket capture-gallery.mjs OUTPUT_DIR');
}

// 【補足】CDP の /json/list でタブ（ターゲット）一覧を取得し、最初の通常ページ（type === 'page'）の
// WebSocket デバッガ URL に接続する。Chrome は about:blank で起動されているので、そのタブを操作対象にする。
const tabs = await fetch(`${endpoint}/json/list`).then((response) => response.json());
const tab = tabs.find((candidate) => candidate.type === 'page');
if (!tab?.webSocketDebuggerUrl) {
  throw new Error(`No page target found at ${endpoint}`);
}

// 【補足】WebSocket の接続完了（open）またはエラーを Promise に変換して待つ。
// { once: true } で各リスナーは 1 回だけ呼ばれて自動解除される。
const socket = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, { once: true });
  socket.addEventListener('error', reject, { once: true });
});

// 【補足】CDP の要求/応答の対応付け。CDP は JSON メッセージに id を付けて送り、
// 応答にも同じ id が返る。pending は「id → 応答待ちの Promise の resolve/reject」の Map。
// id を持たないイベント通知（例: Page.loadEventFired）は pending に無いので無視される。
let nextId = 1;
const pending = new Map();
socket.addEventListener('message', (event) => {
  const message = JSON.parse(event.data);
  const waiter = pending.get(message.id);
  if (!waiter) return;
  pending.delete(message.id);
  if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
  else waiter.resolve(message.result);
});

// 【補足】CDP コマンド（例: 'Page.navigate'）を送り、応答の result で解決される Promise を返す。
// タイムアウトは無いので、応答が来ないと永久に待つ点に注意。
function command(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

// 【補足】ページ内で JavaScript 式（文字列）を評価し、結果の値を返す（Runtime.evaluate）。
// awaitPromise = true なら、式が返す Promise の完了まで CDP 側で待ってくれる。
// returnByValue: true で結果をオブジェクト参照ではなく JSON 化した値として受け取る。
// ページ内で例外が起きた場合は exceptionDetails が返るので Node 側の Error に変換する。
async function evaluate(expression, awaitPromise = false) {
  const result = await command('Runtime.evaluate', {
    expression,
    awaitPromise,
    returnByValue: true,
  });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
  return result.result.value;
}

// 【補足】撮影の準備:
//   1. 出力ディレクトリ <outputRoot>/actions を作成する。
//   2. Page / Runtime ドメインを有効化し、ビューポートを 1600x2200・等倍に固定する
//      （画面サイズや DPI で出力画像が変わらないようにするため）。
//   3. ギャラリーページへ遷移する。
await fs.mkdir(path.join(outputRoot, 'actions'), { recursive: true });
await command('Page.enable');
await command('Runtime.enable');
await command('Emulation.setDeviceMetricsOverride', {
  width: 1600,
  height: 2200,
  deviceScaleFactor: 1,
  mobile: false,
});
await command('Page.navigate', { url: pageUrl });
// 【補足】ページの準備完了を待つ（ページ内で 50ms ごとにポーリング、最大 15 秒）。
// 完了条件: app.js の render() が設定した data-gallery-video-count と .cursor-video の数が一致し、
// かつ全動画の readyState >= 2（HAVE_CURRENT_DATA: 少なくとも現在フレームを表示できる）であること。
// Page.navigate は読み込み完了を待たずに返るため、この待機が無いと未描画のページを撮影してしまう。
await evaluate(
  `new Promise((resolve, reject) => {
    const deadline = Date.now() + 15000;
    const ready = () => {
      const videos = [...document.querySelectorAll(".cursor-video")];
      const expected = Number(document.documentElement.dataset.galleryVideoCount);
      if (Number.isFinite(expected) && videos.length === expected && videos.every((video) => video.readyState >= 2)) resolve(true);
      else if (Date.now() > deadline) reject(new Error("Timed out waiting for videos"));
      else setTimeout(ready, 50);
    };
    ready();
  })`,
  true
);

// 【補足】全 <video class="cursor-video"> を同じクラス・data 属性を持つ <img> に置き換える。
// 動画再生は時間依存で、撮影の瞬間にどのフレームが映るかが不定になる。
// <img> にして PNG フレームを明示的に差し込むことで、毎回同じ GIF が得られる（決定的な出力）。
// data-group / data-state は後でフレーム PNG の URL を組み立てるのに使う。
await evaluate(`(() => {
  for (const video of document.querySelectorAll("video.cursor-video")) {
    const image = document.createElement("img");
    image.className = video.className;
    image.dataset.group = video.dataset.group;
    image.dataset.state = video.dataset.state;
    image.alt = "";
    image.setAttribute("aria-hidden", "true");
    video.replaceWith(image);
  }
  return document.querySelectorAll("img.cursor-video").length;
})()`);

// 【補足】撮影範囲（クリップ矩形）をページ内で計算する。
// data-capture-group="actions" のセクションについて、見出しの上端からグリッドの下端までを、
// 左右 30px・上 28px・下 28px + bottomPadding の余白付きで切り出す。
// 戻り値は { actions: {x, y, width, height} }。キー名（'actions'）がそのまま出力サブディレクトリ名になる。
const clips = await evaluate(`(() => {
  const clipFor = (section, bottomPadding) => {
    const heading = section.querySelector(".section-heading").getBoundingClientRect();
    const grid = section.querySelector(".state-grid").getBoundingClientRect();
    const rect = section.getBoundingClientRect();
    return {
      x: Math.floor(rect.left - 30),
      y: Math.floor(heading.top - 28),
      width: Math.ceil(rect.width + 60),
      height: Math.ceil(grid.bottom - heading.top + 28 + bottomPadding)
    };
  };
  return {
    actions: clipFor(document.querySelector('[data-capture-group="actions"]'), 28)
  };
})()`);

// 【補足】フレームごとの撮影ループ（15fps × 4 秒 = 60 回）。各反復で:
//   1. 全 <img> の src を対応する PNG フレームに差し替え、読み込み完了を待つ。
//      Rust 側のフレームは 30fps で出力されているため、15fps の出力では 1 枚おき（frame * 2）を使う。
//      URL 例: <frameUrlRoot>/actions/click/0004.png
//      各画像は load/error か 1 秒のタイムアウトで待機を打ち切り、最後に全画像が正しく読めたかを判定する。
//   2. 読み込みに失敗した画像があれば、欠けた GIF を作らないよう例外で中断する。
//   3. Page.captureScreenshot でクリップ範囲を PNG 撮影し、base64 をデコードして
//      <outputRoot>/<クリップ名>/<4 桁連番>.png に保存する。
// captureBeyondViewport: true はビューポート外の領域も撮影可能にするための指定。
for (let frame = 0; frame < fps * duration; frame += 1) {
  const sourceFrame = frame * 2;
  const loaded = await evaluate(
    `Promise.all([...document.querySelectorAll("img.cursor-video")].map((image) => {
      const src = ${JSON.stringify(frameUrlRoot)} + "/" +
        image.dataset.group + "/" + image.dataset.state + "/" +
        String(${sourceFrame}).padStart(4, "0") + ".png";
      if (image.src === src && image.complete) return Promise.resolve();
      return new Promise((resolve) => {
        const finish = () => resolve();
        image.addEventListener("load", finish, { once: true });
        image.addEventListener("error", finish, { once: true });
        image.src = src;
        setTimeout(finish, 1000);
      });
    })).then(() => [...document.querySelectorAll("img.cursor-video")]
      .every((image) => image.complete && image.naturalWidth > 0))`,
    true
  );
  if (!loaded) throw new Error(`Failed to load renderer frame ${sourceFrame}`);

  for (const [name, clip] of Object.entries(clips)) {
    const capture = await command('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
      captureBeyondViewport: true,
      clip: { ...clip, scale: 1 },
    });
    await fs.writeFile(
      path.join(outputRoot, name, `${String(frame).padStart(4, '0')}.png`),
      Buffer.from(capture.data, 'base64')
    );
  }
}

// 【補足】CDP 接続を閉じ、撮影条件（クリップ範囲・fps・長さ）を JSON で標準出力に出して終了する。
// Chrome プロセス自体の終了は呼び出し元 cursor-gallery.sh の trap が担当する。
socket.close();
console.log(JSON.stringify({ clips, fps, duration }, null, 2));
