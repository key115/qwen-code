// 【補足】このファイルの役割: SDK 利用者向けの「中断（abort）」エラー型と判定関数を定義する。
// - AbortController.abort() でクエリを止めたときなどに投げられるエラーを表す。
// - packages/sdk-typescript/src/index.ts から公開 API として再エクスポートされ、
//   SDK 利用側は `catch (e) { if (isAbortError(e)) ... }` のように「ユーザーが止めただけ」
//   のケースを通常エラーと区別できる。

// 【補足】Java の独自例外クラス（extends Exception）に相当する。
export class AbortError extends Error {
  constructor(message = 'Operation aborted') {
    super(message);
    this.name = 'AbortError';
    // 【補足】TypeScript を ES5 などにトランスパイルすると、組み込みの Error を継承した
    // クラスでは instanceof が正しく働かないことがある。プロトタイプを明示的に設定して
    // `err instanceof AbortError` が true になるよう保証している。
    Object.setPrototypeOf(this, AbortError.prototype);
  }
}

// 【補足】`error is AbortError` は TypeScript の「型ガード（type guard）」構文。
// 戻り値が true のとき、呼び出し側の if ブロック内で error が AbortError 型として扱われる
// （Java の instanceof 後のキャストを自動でしてくれるイメージ）。
// instanceof だけでなく name === 'AbortError' でも判定するのは、別のライブラリや
// 標準の DOMException（fetch の中断時など）が投げる同名エラーも「中断」とみなすため。
export function isAbortError(error: unknown): error is AbortError {
  return (
    error instanceof AbortError ||
    (typeof error === 'object' &&
      error !== null &&
      'name' in error &&
      error.name === 'AbortError')
  );
}
