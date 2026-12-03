// 【補足】このファイルの役割: Node REPL の `js` ツールにグローバル `cua` として注入される
// Computer Use の JavaScript API オブジェクトを生成する（createCua）。
// 呼び出し元: packages/node-repl/src/runtime/kernel.mjs（config.preloadCua のとき `@qwen-code/cua-sdk/runtime` を import）。
// 構成: index.js の ComputerUse（ネイティブ driver とのセッション）を遅延接続し、
//   - getApp() → アプリ単位の操作ハンドル（handle() で包んだ不変オブジェクト）
//   - desktop → デスクトップ全体への座標操作
//   - getBrowser/getTab/createBrowserTab → browser.js のブラウザファサード
// を公開する。観測系メソッドの結果（テキスト・画像）は runtime.write / runtime.emitImage で自動表示される。
import { ComputerUse } from './index.js';
import { documentation } from './documentation.js';
import { createBrowserFacade } from './browser.js';

// 【補足】runtime: Node REPL が提供する出力・中断用オブジェクト（write, emitImage, signal を使う）。
// computer / browserModule はテスト用の差し込み口（未指定なら実物を遅延ロード）。
export function createCua(runtime, { computer, browserModule } = {}) {
  const browser = createBrowserFacade(runtime, browserModule && (() => Promise.resolve(browserModule)));
  let closed = false;
  // 【補足】connection は ComputerUse への接続 Promise。最初の操作時に作られ、以後は共有される。
  let connection = computer ? Promise.resolve(computer) : undefined;
  const handles = new WeakMap();
  // 【補足】各呼び出しの共通オプション。既定で REPL セルの中断シグナル（AbortSignal）を付ける（value 側の signal が優先）。
  const options = (value = {}) => ({ signal: runtime.signal, ...value });
  // 【補足】JS 側の camelCase オプション（例: forceFull）を driver が期待する snake_case（force_full）に変換する。
  // signal と emit は JS ランタイム側でだけ使うので driver には渡さない。
  const parameters = (input = {}) => Object.fromEntries(
    Object.entries(input).filter(([key]) => key !== 'signal' && key !== 'emit')
      .map(([key, value]) => [key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`), value]),
  );
  // 【補足】click(22) のような数値は要素 ID として {element: 22} に、{x,y} はそのまま座標として渡す。
  const point = (value) => typeof value === 'number' ? { element: value } : value;
  // 【補足】ComputerUse.create() で driver セッションを遅延生成する。失敗時は connection を戻し、次回呼び出しで再試行できるようにする。
  async function connected() {
    if (closed) throw new Error('Computer Use session is closed.');
    if (!connection) {
      connection = ComputerUse.create(options()).catch((error) => {
        connection = undefined;
        throw error;
      });
    }
    return connection;
  }
  // 【補足】driver の結果（text と images）を REPL に表示し、テキストを返す。画像は data URL に変換して emitImage する。
  async function display(result, emit = true) {
    if (emit) {
      if (result.text) runtime.write(result.text);
      for (const image of result.images) {
        await runtime.emitImage(`data:${image.mimeType};base64,${image.dataBase64}`);
      }
    }
    return result.text;
  }
  // 【補足】ComputerUseApp を公開用の不変オブジェクト（Object.freeze）に包む。WeakMap で同じ app には同じラッパーを返す。
  // observe: 観測系の呼び出し。結果のテキストを返す。readOnly: true も渡しているが、index.js の appCall() は
  //   これを読まず interface.json の read_only で判定する（観測系はそこで読み取り専用＝失効時に自動再接続・再試行の対象）。
  // act: 変更を伴う操作。結果は表示するが戻り値は void（README の「Actions return void」に対応）。
  function handle(app) {
    if (handles.has(app)) return handles.get(app);
    async function observe(name, input = {}) {
      const result = await app.call(name, parameters(input), { ...options(input), readOnly: true });
      return display(result, input.emit !== false);
    }
    async function act(name, args, input = {}) {
      await display(await app.call(name, { ...parameters(input), ...args }, options(input)));
    }
    const wrapped = Object.freeze({
      name: app.name,
      getAXState: (input) => observe('get_ax_state', input),
      getScreenshot: (input) => observe('get_screenshot', input),
      getAXStateAndScreenshot: (input) => observe('get_ax_state_and_screenshot', input),
      click: (target, input) => act('click', point(target), input),
      doubleClick: (target, input) => act('double_click', point(target), input),
      rightClick: (target, input) => act('right_click', point(target), input),
      scroll: (target, input) => act('scroll', point(target), input),
      drag: (input) => act('drag', {}, input),
      performSecondaryAction: (element, action, input) => act('perform_secondary_action', { element, action }, input),
      setValue: (element, value, input) => act('set_value', { element, value }, input),
      typeText: (text, input) => act('type_text', { text }, input),
      paste: (text, input) => act('paste', { text }, input),
      selectText: (element, text, input) => act('select_text', { element, text }, input),
      pressKey: (key, input) => act('press_key', { key }, input),
      hotkey: (keys, input) => act('hotkey', { keys }, input),
    });
    handles.set(app, wrapped);
    return wrapped;
  }
  // 【補足】デスクトップ操作も app.js の #tail と同じ方式で直列化する。scope: 'desktop' を付けて driver を呼ぶ。
  // 戻り値は get_screenshot のときだけテキスト、それ以外は undefined。
  let desktopTail = Promise.resolve();
  function desktopCall(name, args, input = {}) {
    const next = desktopTail.catch(() => {}).then(async () => {
      const result = await (await connected()).appCall(name, { ...parameters(input), ...args, scope: 'desktop' }, options(input));
      const text = await display(result, input.emit !== false);
      return name === 'get_screenshot' ? text : undefined;
    });
    desktopTail = next;
    return next;
  }
  const desktop = Object.freeze({
    getScreenshot: (input) => desktopCall('get_screenshot', {}, input),
    click: (target, input) => desktopCall('click', target, input),
    doubleClick: (target, input) => desktopCall('double_click', target, input),
    rightClick: (target, input) => desktopCall('right_click', target, input),
    scroll: (target, input) => desktopCall('scroll', target, input),
    drag: (input) => desktopCall('drag', {}, input),
    typeText: (text, input) => desktopCall('type_text', { text }, input),
    pressKey: (key, input) => desktopCall('press_key', { key }, input),
    hotkey: (keys, input) => desktopCall('hotkey', { keys }, input),
    keyDown: (key, input) => desktopCall('key_down', { key }, input),
    keyUp: (key, input) => desktopCall('key_up', { key }, input),
  });
  return Object.freeze({
    desktop,
    getBrowser: browser.getBrowser,
    getTab: browser.getTab,
    createBrowserTab: browser.createBrowserTab,
    // 【補足】Symbol.asyncDispose は `await using` 構文などで使われる非同期破棄プロトコル（Java の AutoCloseable に近い）。
    // 実行中のデスクトップ操作の完了を待ってから driver 接続を閉じ、最後に必ずブラウザ側も閉じる（finally）。
    async [Symbol.asyncDispose]() {
      if (closed) return;
      closed = true;
      try {
        await desktopTail.catch(() => {});
        if (connection) await (await connection.catch(() => undefined))?.close();
      } finally {
        await browser.close();
      }
    },
    // 【補足】説明文（documentation.js）を再表示する。コンテキスト圧縮で説明が失われた後に LLM が呼ぶ想定。
    rewriteDocumentation() {
      const text = documentation();
      runtime.write(text);
      return text;
    },
    async getState({ emit = true, ...input } = {}) {
      return display(await (await connected()).getState(options(input)), emit);
    },
    // 【補足】アプリ名などで対象アプリを解決し、初期 AX 状態を表示してから操作ハンドルを返す。
    async getApp(selector) {
      const { app, initial } = await (await connected()).getApp(selector, options());
      await display(initial);
      return handle(app);
    },
  });
}
