// 【補足】このファイルの役割: Computer Use ランタイムの `cua` オブジェクトに、ブラウザ操作用の
// getBrowser / getTab / createBrowserTab を提供するファサード（facade）を作る。
// 実体はリポジトリ内の @qwen-code/browser-use SDK（Chrome 拡張経由でブラウザを操作）で、
// ここでは遅延ロード・ブラウザ選択・取得したハンドルの表示（runtime.write）だけを行い、SDK のハンドルはそのまま返す。
// 呼び出し元: runtime.js の createCua()。runtime は Node REPL（packages/node-repl/src/runtime/kernel.mjs）が渡す出力先。

// 【補足】load は SDK を読み込む関数。既定は動的 import（ESM の `import()` は Promise を返す遅延ロード）。
// テストでは差し替え可能にするため引数化されている。
export function createBrowserFacade(runtime, load = () => import('@qwen-code/browser-use')) {
  // 【補足】クロージャ内の状態: module=ロード済み SDK、agent=ブラウザランタイム接続、
  // closed=close() 済みフラグ、browsers=ブラウザ ID → ブラウザハンドルのキャッシュ。
  let module;
  let agent;
  let closed = false;
  const browsers = new Map();
  // 【補足】SDK をロードしてブラウザランタイムに接続する（初回のみ実行し以降は再利用）。
  // await の前後で 2 回 closed を確認するのは、ロード待ちの間に close() された場合に接続を作らないため。
  // `??=` は「左辺が null/undefined のときだけ代入」する論理代入演算子。
  async function connected() {
    if (closed) throw new Error('Computer Use browser session is closed.');
    const loaded = module ?? await load();
    if (closed) throw new Error('Computer Use browser session is closed.');
    module = loaded;
    return (agent ??= await module.setupBrowserRuntime());
  }
  // 【補足】selector（ブラウザ ID 文字列、または {id} オブジェクト、省略可）に一致するブラウザを 1 つだけ選ぶ。
  // ID か名前（例: "Chrome"）に一致するものがちょうど 1 件でなければ、候補一覧付きでエラーにする。
  // 初めて選んだブラウザはそのドキュメントとタブ一覧を runtime.write で表示し（LLM が読む前提）、ハンドルをキャッシュする。
  async function getBrowser(selector) {
    const current = await connected();
    const inventory = await current.browsers.list();
    const id = typeof selector === 'string' ? selector : selector?.id;
    const matches = inventory.filter((browser) => id === undefined || browser.id === id || browser.name === id);
    if (matches.length !== 1) {
      throw new Error(`Select one exact browser ID or name. Available browsers: ${JSON.stringify(inventory)}`);
    }
    const info = matches[0];
    if (!browsers.has(info.id)) {
      const browser = await current.browsers.get(info.id);
      runtime.write(await browser.documentation());
      runtime.write(await browser.tabs.list());
      browsers.set(info.id, browser);
    }
    return browsers.get(info.id);
  }
  // 【補足】タブの DOM スナップショットを表示してからタブハンドルを返す（選択直後に状態を見せるため）。
  async function show(tab) {
    runtime.write(await tab.playwright.domSnapshot());
    return tab;
  }
  return {
    getBrowser,
    // 【補足】reference がタブ ID 文字列ならそのタブを、{url} ならその URL と完全一致するタブを 1 つ選ぶ。
    // 同じ URL のタブが 0 件または複数ある場合は曖昧なのでエラーにし、タブ ID での指定を促す。
    async getTab(reference, { browser: selector } = {}) {
      const browser = await getBrowser(selector);
      if (typeof reference === 'string') return show(await browser.tabs.get(reference));
      if (typeof reference?.url !== 'string') throw new TypeError('getTab expects a tab ID or {url}.');
      const matches = (await browser.tabs.list()).filter((tab) => tab.url === reference.url);
      if (matches.length !== 1) throw new Error(`Expected one tab with URL ${reference.url}; found ${matches.length}. Select its tab ID.`);
      return show(await browser.tabs.get(matches[0].id));
    },
    // 【補足】指定ブラウザで新しいタブを開き、url があれば遷移してから状態を表示する。
    async createBrowserTab(selector, url) {
      const browser = await getBrowser(selector);
      const tab = await browser.tabs.new();
      if (url !== undefined) await tab.goto(url);
      return show(tab);
    },
    // 【補足】runtime.js の Symbol.asyncDispose（セッション終了時）から呼ばれる。SDK をロード済みのときだけランタイムを閉じる。
    async close() {
      closed = true;
      browsers.clear();
      if (module) await module.closeBrowserRuntime();
    },
  };
}
