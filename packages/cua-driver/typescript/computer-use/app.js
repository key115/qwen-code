// 【補足】このファイルの役割: Computer Use（デスクトップアプリ操作）で「1 つのアプリ」を表すハンドル
// ComputerUseApp を定義する。index.js の ComputerUse.getApp() が driver から返されたアプリ ID ごとに
// 1 個だけ生成し、runtime.js の createCua() 内 handle() が getAXState/click などの公開メソッドで包む。
// このクラス自体は状態（ウィンドウ・要素 ID 等）を持たず、引数に app セレクタを足して
// ComputerUse.appCall() に委譲し、同じアプリへの呼び出しを直列化（serialization）することだけが責務。

/** Typed arguments and same-application serialization; all target state lives in the driver. （型付き引数と同一アプリ内での直列化を担う。対象の状態はすべて driver 側が持つ） */
export class ComputerUseApp {
  // 【補足】`#` で始まるフィールドは ECMAScript のプライベートフィールド（Java の private に相当し、
  // 実行時にも外部からアクセス不可）。#tail は「直前の呼び出しの Promise」で、呼び出しを数珠つなぎにするためのキュー末尾。
  #computer;
  #selector;
  #tail = Promise.resolve();
  // 【補足】computer: 親の ComputerUse インスタンス、selector: driver が返したアプリ ID、name: 表示用アプリ名。
  constructor(computer, selector, name) {
    this.#computer = computer;
    this.#selector = selector;
    this.name = name;
  }
  // 【補足】ツール名 name と引数 args で driver を呼ぶ。手順:
  //   1. 直前の呼び出し（#tail）の完了を待つ。失敗していても catch で握りつぶし、後続呼び出しは実行する。
  //   2. args に app: selector を付けて ComputerUse.appCall() を呼ぶ。
  //   3. その Promise を新しい #tail にして返す。
  // これにより同一アプリへの操作（クリック→入力など）が並行実行されず、発行順に 1 つずつ処理される。
  // 呼び出し元自身には元のエラーがそのまま伝わる（catch は待ち合わせ用のみ）。
  call(name, args = {}, options = {}) {
    const pending = this.#tail.catch(() => {}).then(() =>
      this.#computer.appCall(name, { ...args, app: this.#selector }, options));
    this.#tail = pending;
    return pending;
  }
}
