/** Thin session transport for the driver-owned Computer Use interface. （driver が所有する Computer Use インターフェースへの薄いセッション転送層） */
// 【補足】このファイルの役割: ネイティブ（Rust 製、UniFFI でバインドされた）CUA driver SDK
// `@qwen-code/cua-sdk` とのセッションを管理する ComputerUse クラスを提供する。
// 主な責務: セッションの生成/接続、各呼び出しの操作ライフサイクル（accepted→dispatched→committed→completed）管理、
// 中断シグナル（AbortSignal）の扱い、セッション失効時の再接続、ツール結果のエラー変換、終了処理。
// 呼び出し元: runtime.js の createCua()（ComputerUse.create）と app.js の ComputerUseApp（appCall）。
// 型定義は index.d.ts、テストは test/computer-use.test.mjs 等。
import { randomUUID } from 'node:crypto';
import { ComputerUseApp } from './app.js';
import manifest from './interface.json' with { type: 'json' };

// 【補足】TTL（有効期限）を明示的に要求された場合の既定値: セッション全体 1 時間、無操作 5 分。
// どちらも指定されなければ TTL 0（無期限）になる（sessionOptions() 参照）。
const DEFAULT_EXPLICIT_SESSION_TTL_SECONDS = 60 * 60;
const DEFAULT_EXPLICIT_IDLE_TTL_SECONDS = 5 * 60;
// 【補足】このエラーコードが返ったら、読み取り専用の呼び出しに限りセッションを作り直して 1 回だけ再試行する（#invoke 参照）。
const RECONNECTABLE_SESSION_CODES = new Set(['authorization_context_expired', 'session_unavailable']);
async function loadCuaDriver() { return import('@qwen-code/cua-sdk'); }

// 【補足】driver 由来のエラー情報（code, reason, sent=送信済みか, next=次に取るべき行動, details）を保持する例外クラス。
// README にある通り、MCP 直呼びでも JS 経由でも同じフィールドが保たれる。
export class ComputerUseError extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = 'ComputerUseError';
    this.code = info.code;
    this.reason = info.reason;
    this.sent = info.sent;
    this.next = info.next;
    this.details = info.details;
  }
}

// 【補足】driver の生のツール結果を { text, structured, images, operation } に正規化する。
// structuredJson（JSON 文字列）があればパースし、isError なら ComputerUseError に変換して投げる。
function unwrapToolResult(tool, result, operation) {
  const structured = result.structuredJson ? JSON.parse(result.structuredJson) : undefined;
  if (result.isError) {
    throw new ComputerUseError(result.text || `${tool} failed`, {
      ...structured, code: structured?.code ?? result.errorCode,
      details: { ...structured, operation },
    });
  }
  return { text: result.text ?? '', structured, images: result.images ?? [], operation };
}

function requirePositiveInteger(name, value, { allowZero = false } = {}) {
  if (!Number.isSafeInteger(value) || value < (allowZero ? 0 : 1)) {
    throw new ComputerUseError(
      `${name} must be ${allowZero ? "a non-negative" : "a positive"} integer`,
    );
  }
  return value;
}

function requireIntegerRange(name, value, minimum, maximum) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new ComputerUseError(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

function requireAbortSignal(signal) {
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw new ComputerUseError("signal must be an AbortSignal");
  }
  return signal;
}

function operationSnapshot(operation) {
  return Object.freeze({
    id: operation.id,
    state: operation.state,
    dispatched: operation.dispatched,
    committed: operation.committed,
    cancellationRequested: operation.cancellationRequested,
  });
}

// 【補足】1 回の呼び出しを表す操作レコードを作る。AbortSignal が発火すると cancellationRequested を立てるだけで、
// 実行中の処理を強制停止はしない（どの段階で中断を反映するかは呼び出し側が判断する）。
// release() でリスナーを外すことを必ず finally で行う（リスナーのリーク防止）。
function beginOperation(method, signal) {
  requireAbortSignal(signal);
  const operation = {
    id: randomUUID(),
    method,
    state: "accepted",
    dispatched: false,
    committed: false,
    cancellationRequested: signal?.aborted === true,
  };
  const onAbort = () => {
    operation.cancellationRequested = true;
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  return {
    operation,
    release: () => signal?.removeEventListener("abort", onAbort),
  };
}

function cancelledBeforeDispatch(method, operation) {
  operation.state = "completed";
  throw new ComputerUseError(`${method} was cancelled before dispatch`, {
    code: "call_cancelled",
    details: { method, operation: operationSnapshot(operation) },
  });
}

// 【補足】まだ何も送信していない段階で、シグナルが既に中断済みなら call_cancelled で即失敗させる。
function requireDispatchableSignal(method, signal) {
  const lifecycle = beginOperation(method, signal);
  try {
    if (lifecycle.operation.cancellationRequested) {
      cancelledBeforeDispatch(method, lifecycle.operation);
    }
  } finally {
    lifecycle.release();
  }
}

// 【補足】ネイティブ呼び出しの最終結果を待つ。signal.waitUntil があれば（Node REPL が提供する
// キャンセル用バリア）それを通して待つことで、REPL 側がネイティブ処理の完了まで後片付けを待てるようにする。
function awaitNativeTerminal(value, signal) {
  const promise = Promise.resolve(value);
  const waitUntil = signal?.waitUntil;
  return typeof waitUntil === "function" ? waitUntil.call(signal, promise) : promise;
}

function createTrustedSessionAsync(sdk, owner, options) {
  if (typeof sdk.createTrustedSessionAsync !== "function") {
    throw new ComputerUseError("typed CUA SDK lacks asynchronous session binding", {
      code: "typed_sdk_method_unavailable",
    });
  }
  return sdk.createTrustedSessionAsync(owner, options);
}

function requireNonEmptyString(name, value) {
  if (typeof value !== "string" || value.length === 0) {
    throw new ComputerUseError(`${name} must be a non-empty string`);
  }
  return value;
}

// 【補足】セッション生成オプションを組み立てる。TTL は「どちらかが指定されたら両方とも有限（既定値で補完）、
// どちらも未指定なら 0（無期限）」。idle TTL がセッション TTL を超えるのは矛盾なのでエラー。
// publicSession はセッション名（未指定なら PID と乱数から生成）。権限モードは常に Standard。
// TTL を BigInt にするのは、Rust 側の u64 を UniFFI が BigInt として受け取るため【推測】。
function sessionOptions(sdk, options) {
  const finiteLifetimeRequested =
    options.sessionTtlSeconds !== undefined || options.idleTtlSeconds !== undefined;
  const ttlSeconds = requirePositiveInteger(
    "sessionTtlSeconds",
    finiteLifetimeRequested
      ? (options.sessionTtlSeconds ?? DEFAULT_EXPLICIT_SESSION_TTL_SECONDS)
      : 0,
    { allowZero: !finiteLifetimeRequested },
  );
  const idleTtlSeconds = requirePositiveInteger(
    "idleTtlSeconds",
    finiteLifetimeRequested ? (options.idleTtlSeconds ?? DEFAULT_EXPLICIT_IDLE_TTL_SECONDS) : 0,
    { allowZero: !finiteLifetimeRequested },
  );
  if (idleTtlSeconds > ttlSeconds) {
    throw new ComputerUseError("idleTtlSeconds cannot exceed sessionTtlSeconds");
  }
  const publicSession =
    options.session ?? `computer-use-${process.pid}-${randomUUID().slice(0, 8)}`;
  requireNonEmptyString("session", publicSession);
  return {
    publicSession,
    mode: sdk.SessionPermissionMode.Standard,
    ttlSeconds: BigInt(ttlSeconds),
    idleTtlSeconds: BigInt(idleTtlSeconds),
    capabilityManifestPath: undefined,
    boundedManifestPath: undefined,
  };
}

// 【補足】埋め込み driver の設定。許可する権限モードを Standard のみに絞り、Unrestricted は承認しない。
// TTL の上限をこのセッションの TTL と同じにする（セキュリティ上の権限最小化）。
function configuredDriverOptions(sdk, options) {
  const session = sessionOptions(sdk, options);
  return {
    session,
    driver: {
      claudeCodeCompatibility: false,
      authorization: {
        allowedModes: [sdk.SessionPermissionMode.Standard],
        compatibilityMode: sdk.SessionPermissionMode.Standard,
        compatibilityCapabilityManifestPath: undefined,
        compatibilityBoundedManifestPath: undefined,
        unrestrictedAcknowledged: false,
        maxSessionTtlSeconds: session.ttlSeconds,
        maxIdleTtlSeconds: session.idleTtlSeconds,
      },
    },
  };
}

// 【補足】driver 所有者（ランタイム/クライアント）を破棄する。shutdown と uniffiDestroy（ネイティブメモリ解放）の
// 両方を必ず試し、最初に起きたエラーだけを最後に投げる（`??=` で最初のエラーを保持）。
async function destroyOwner(owner) {
  let failure;
  if (typeof owner?.shutdown === "function") {
    try {
      await owner.shutdown();
    } catch (error) {
      failure = error;
    }
  }
  if (typeof owner?.uniffiDestroy === "function") {
    try {
      owner.uniffiDestroy();
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
}

// 【補足】セッションハンドルを閉じる。非同期 closeAsync を優先し、無ければ同期 close。その後ネイティブ資源を解放する。
async function destroySessionHandle(session) {
  let failure;
  if (typeof session?.closeAsync === "function") {
    try {
      await session.closeAsync();
    } catch (error) {
      failure = error;
    }
  } else if (typeof session?.close === "function") {
    try {
      session.close();
    } catch (error) {
      failure = error;
    }
  }
  if (typeof session?.uniffiDestroy === "function") {
    try {
      session.uniffiDestroy();
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
}

// 【補足】ネイティブ driver セッション 1 つを表すクラス。
// #driver: 現在のセッション（再接続中は undefined になりうる）、#owner: driver ランタイム、
// #connectionGeneration: 再接続のたびに増える世代番号（古い世代での再接続要求を無視するため）、
// #reconnectPromise: 進行中の再接続（並行呼び出しが同じ再接続を共有する）、#apps: アプリ ID → ComputerUseApp。
export class ComputerUse {
  #driver;
  #owner;
  #sdk;
  #ownsSession;
  #publicSession;
  #sessionFactory;
  #reconnectPromise;
  #connectionGeneration = 1;
  #closed = false;
  #apps = new Map();

  /** Internal injection seam for hermetic tests. Use create/connect in applications. （外部依存のないテスト用の内部注入口。アプリケーションでは create/connect を使うこと） */
  constructor(
    driver,
    {
      owner = driver,
      sdk = {},
      ownsSession = false,
      publicSession,
      sessionFactory,
    } = {},
  ) {
    if (!driver || typeof driver.callTool !== "function") {
      throw new ComputerUseError("ComputerUse requires a typed driver session");
    }
    this.#driver = driver;
    this.#owner = owner;
    this.#sdk = sdk;
    this.#ownsSession = ownsSession;
    this.#publicSession = publicSession;
    this.#sessionFactory = sessionFactory;
  }

  /** Create a same-process configured runtime and one bound standard session. （同一プロセス内に設定済みランタイムを作り、Standard セッションを 1 つ結び付ける） */
  // 【補足】手順: 1. 中断済みでないか確認 → 2. SDK を動的 import → 3. 埋め込み driver を生成
  // → 4. 再度中断確認 → 5. 信頼済みセッションを非同期生成 → 6. 再接続用の sessionFactory を持たせて返す。
  // 途中で失敗したら生成した driver（owner）を必ず破棄してから例外を再送出する。
  // 【補足】コンストラクタに environment: process.env を渡しているが、コンストラクタの分割代入では受け取っておらず未使用。
  static async create(options = {}) {
    const signal = options.signal;
    requireDispatchableSignal("createTrustedSession", signal);
    const sdk = await loadCuaDriver();
    const configured = configuredDriverOptions(sdk, options);
    const owner = sdk.CuaDriver.createConfigured(configured.driver);
    try {
      requireDispatchableSignal("createTrustedSession", signal);
      const session = await awaitNativeTerminal(
        createTrustedSessionAsync(sdk, owner, configured.session),
        signal,
      );
      return new ComputerUse(session, {
        owner,
        sdk,
        ownsSession: true,
        publicSession: configured.session.publicSession,
        environment: process.env,
        sessionFactory: (publicSession) =>
          createTrustedSessionAsync(sdk, owner, {
            ...configured.session,
            publicSession,
          }),
      });
    } catch (error) {
      await destroyOwner(owner);
      throw error;
    }
  }

  /** Compatibility factory; ordinary serve daemons reject trusted session binding. （互換用ファクトリ。通常の serve デーモンは信頼済みセッションの結び付けを拒否する） */
  // 【補足】create() との違いは driver を埋め込まず、socketPath の既存デーモンに CuaDriver.connect() で接続する点のみ。
  static async connect(options = {}) {
    const signal = options.signal;
    requireDispatchableSignal("createTrustedSession", signal);
    const sdk = await loadCuaDriver();
    const configured = configuredDriverOptions(sdk, options);
    const owner = sdk.CuaDriver.connect(options.socketPath);
    try {
      requireDispatchableSignal("createTrustedSession", signal);
      const session = await awaitNativeTerminal(
        createTrustedSessionAsync(sdk, owner, configured.session),
        signal,
      );
      return new ComputerUse(session, {
        owner,
        sdk,
        ownsSession: true,
        publicSession: configured.session.publicSession,
        environment: process.env,
        sessionFactory: (publicSession) =>
          createTrustedSessionAsync(sdk, owner, {
            ...configured.session,
            publicSession,
          }),
      });
    } catch (error) {
      await destroyOwner(owner);
      throw error;
    }
  }

  #requireOpen() {
    if (this.#closed) throw new ComputerUseError("ComputerUse instance is closed");
  }

  // 【補足】driver メソッドを 1 回呼ぶ中核処理。操作状態を管理し、「送信前の中断」と「送信後の中断」を区別する:
  //   - 送信（dispatch）前に中断 → call_cancelled（何も起きていないことが確定）。
  //   - 送信後は中断しても結果を待ち切る。その後エラーなら「未コミットとは断定できない」旨のエラーにする。
  // mutating（変更系）で拒否（Refused）されず成功したら committed とみなす。
  // 進行中の再接続があれば待ち、driver が無ければ（前回再接続に失敗等）先に再接続を試みる。
  async #call(method, input, { signal, mutating = false, onDispatch } = {}) {
    this.#requireOpen();
    const lifecycle = beginOperation(method, signal);
    const { operation } = lifecycle;
    try {
      const reconnect = this.#reconnectPromise;
      if (reconnect) await reconnect;
      this.#requireOpen();
      if (!this.#driver && typeof this.#sessionFactory === "function") {
        await this.#reconnect(this.#connectionGeneration, { signal });
      }
      if (operation.cancellationRequested) {
        cancelledBeforeDispatch(method, operation);
      }
      const driver = this.#driver;
      const call = driver?.[method];
      if (typeof call !== "function") {
        throw new ComputerUseError(`typed CuaDriver method ${method} is unavailable`, {
          code: "typed_sdk_method_unavailable",
        });
      }
      onDispatch?.(this.#connectionGeneration);
      if (operation.cancellationRequested) {
        cancelledBeforeDispatch(method, operation);
      }
      operation.state = "dispatched";
      operation.dispatched = true;

      // Do not hand caller cancellation to UniFFI after dispatch. UniFFI drops
      // the Rust future immediately, while platform work may continue. Awaiting
      // the native terminal result is what prevents ambiguous late actions.
      //
      // 日本語
      // 送信後は呼び出し元のキャンセルを UniFFI に渡さないこと。UniFFI は Rust の future を即座に破棄するが、
      // OS 側の処理は続く可能性がある。ネイティブの最終結果を待ち切ることで、
      // 「キャンセルしたはずの操作が後から実行される」という曖昧な遅延動作を防いでいる。
      // 【補足】callTool は (ツール名, JSON 文字列の引数) という別シグネチャなので分岐している。
      // ActionEffect.Refused が SDK に無い場合は 4 をフォールバック値として使う。
      const pending = method === "callTool"
        ? call.call(driver, input.name, JSON.stringify(input.args))
        : call.call(driver, input);
      const value = await awaitNativeTerminal(pending, signal);
      const refusedEffect = this.#sdk.ActionEffect?.Refused ?? 4;
      const refused =
        value?.action?.effect === refusedEffect || value?.action?.effect === "refused";
      if (mutating && !refused && (value?.action !== undefined || value?.isError !== true)) {
        operation.state = "committed";
        operation.committed = true;
      }
      operation.state = "completed";
      return { value, operation: operationSnapshot(operation) };
    } catch (error) {
      if (operation.state !== "completed") operation.state = "completed";
      if (operation.dispatched && operation.cancellationRequested) {
        throw new ComputerUseError(
          `${method} failed after dispatch; cancellation did not establish that the action was uncommitted`,
          {
            code: error?.code,
            details: { cause: error, operation: operationSnapshot(operation) },
          },
        );
      }
      throw error;
    } finally {
      lifecycle.release();
    }
  }

  // 【補足】#call を包み、読み取り専用の呼び出しに限ってセッション失効系エラー時に 1 回だけ再接続・再試行する。
  // 変更系の操作は二重実行の危険があるため自動再試行しない（README:「A dispatched action is never automatically replayed」）。
  // dispatchedGeneration を渡すのは、失敗した世代と現在の世代が違えば（他の呼び出しが既に再接続済み）再接続を省くため。
  async #invoke(method, input, { readOnly = false, afterReconnect, signal, onDispatch } = {}) {
    let activeInput = input;
    let retried = false;
    while (true) {
      let dispatchedGeneration;
      try {
        const { value, operation } = await this.#call(method, activeInput, {
          signal,
          mutating: !readOnly,
          onDispatch: (generation) => {
            dispatchedGeneration = generation;
            onDispatch?.(generation);
          },
        });
        return unwrapToolResult(method, value, operation);
      } catch (error) {
        if (
          !readOnly ||
          retried ||
          !RECONNECTABLE_SESSION_CODES.has(error?.code) ||
          typeof this.#sessionFactory !== "function"
        ) {
          throw error;
        }
        await this.#reconnect(dispatchedGeneration, { signal });
        activeInput = afterReconnect ? await afterReconnect() : input;
        retried = true;
      }
    }
  }

  get connectionGeneration() {
    return this.#connectionGeneration;
  }

  // 【補足】driver の listToolsJson() から実行中のプラットフォーム（macos/windows/linux）を取得する。
  async getPlatform(options = {}) {
    this.#requireOpen();
    requireDispatchableSignal("getPlatform", options.signal);
    if (typeof this.#owner?.listToolsJson !== "function") {
      throw new ComputerUseError("the connected driver does not report its platform", {
        code: "driver_platform_unavailable",
      });
    }
    const raw = await awaitNativeTerminal(this.#owner.listToolsJson(), options.signal);
    let platform;
    try {
      platform = JSON.parse(raw)?.platform;
    } catch {
      throw new ComputerUseError("the connected driver returned invalid platform metadata", {
        code: "driver_platform_unavailable",
      });
    }
    if (!["macos", "windows", "linux"].includes(platform)) {
      throw new ComputerUseError("the connected driver did not report a supported platform; update the driver and SDK", {
        code: "driver_platform_unavailable",
      });
    }
    return platform;
  }

  async sessionInfo(options = {}) {
    const { value } = await this.#call("getSession", {}, options);
    return value;
  }

  async reconnect(options = {}) {
    this.#requireOpen();
    if (!this.#ownsSession || typeof this.#sessionFactory !== "function") {
      throw new ComputerUseError("this ComputerUse instance cannot reconnect", {
        code: "reconnect_unavailable",
      });
    }
    return this.#reconnect(this.#connectionGeneration, options);
  }

  // 【補足】セッションの作り直し。手順:
  //   1. expectedGeneration が古ければ既に誰かが再接続済みなので何もしない。進行中なら同じ Promise を返す（多重実行防止）。
  //   2. 旧セッションを破棄 → sessionFactory で新セッション生成（公開セッション名は新しい UUID）。
  //   3. その間に close() されたか世代が変わっていれば新セッションを破棄する。
  //   4. 問題なければ差し替えて世代番号を +1。完了後に #reconnectPromise をクリアする。
  async #reconnect(expectedGeneration, { signal } = {}) {
    this.#requireOpen();
    if (expectedGeneration !== this.#connectionGeneration) {
      return { connectionGeneration: this.#connectionGeneration };
    }
    if (this.#reconnectPromise) {
      return this.#reconnectPromise;
    }

    const previous = this.#driver;
    const lifecycle = beginOperation("reconnect", signal);
    const operation = (async () => {
      try {
        if (lifecycle.operation.cancellationRequested) {
          cancelledBeforeDispatch("reconnect", lifecycle.operation);
        }
        lifecycle.operation.state = "dispatched";
        lifecycle.operation.dispatched = true;
        await destroySessionHandle(previous);
        this.#driver = undefined;
        let replacement;
        const replacementPublicSession =
          this.#publicSession === undefined ? undefined : randomUUID();
        try {
          replacement = await awaitNativeTerminal(
            this.#sessionFactory(replacementPublicSession),
            signal,
          );
        } catch (error) {
          if (this.#closed) throw new ComputerUseError("ComputerUse instance is closed");
          throw new ComputerUseError("failed to create a replacement CUA session", {
            code: "reconnect_failed",
            details: { cause: error },
          });
        }

        if (this.#closed || expectedGeneration !== this.#connectionGeneration) {
          await destroySessionHandle(replacement);
          if (this.#closed) throw new ComputerUseError("ComputerUse instance is closed");
          return { connectionGeneration: this.#connectionGeneration };
        }
        this.#driver = replacement;
        if (replacementPublicSession !== undefined) {
          this.#publicSession = replacementPublicSession;
        }
        this.#connectionGeneration += 1;
            lifecycle.operation.state = "committed";
        lifecycle.operation.committed = true;
        lifecycle.operation.state = "completed";
        return {
          connectionGeneration: this.#connectionGeneration,
          operation: operationSnapshot(lifecycle.operation),
        };
      } finally {
        if (lifecycle.operation.state !== "completed") {
          lifecycle.operation.state = "completed";
        }
        lifecycle.release();
      }
    })();
    this.#reconnectPromise = operation;
    const clearReconnect = () => {
      if (this.#reconnectPromise === operation) this.#reconnectPromise = undefined;
    };
    void operation.then(clearReconnect, clearReconnect);
    return operation;
  }

  // 【補足】interface.json の read_only 定義でツールが読み取り専用か判定し、callTool として呼ぶ（app.js / runtime.js から使われる）。
  async appCall(name, args = {}, { signal } = {}) {
    const readOnly = manifest.tools.find((tool) => tool.name === name)?.read_only === true;
    return this.#invoke('callTool', { name, args }, { signal, readOnly });
  }

  // 【補足】options に readOnly: true を足しているが、appCall は第 3 引数から signal しか取り出さないため実際には使われない
  // （読み取り専用かどうかは appCall 内で interface.json を参照して決まる）。
  async getState(options = {}) {
    return this.appCall('get_state', {}, { ...options, readOnly: true });
  }

  // 【補足】get_app でアプリを解決し、driver が返したアプリ ID ごとに ComputerUseApp を 1 つだけ作ってキャッシュする。
  async getApp(selector, options = {}) {
    const initial = await this.appCall('get_app', { app: selector }, options);
    const id = initial.structured.app;
    if (!this.#apps.has(id)) {
      this.#apps.set(id, new ComputerUseApp(this, id, initial.structured.name));
    }
    return { app: this.#apps.get(id), initial };
  }

  /** Close the bound session, then the owning runtime/client handle. （結び付いたセッションを閉じ、次に所有するランタイム/クライアントのハンドルを閉じる） */
  // 【補足】自分が作ったセッションなら endSession → ハンドル破棄、最後に owner を破棄。途中で失敗しても全段階を実行し、最初のエラーを投げる。
  async close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#apps.clear();
    let failure;
    if (this.#ownsSession && typeof this.#driver?.endSession === "function") {
      try {
        await this.#driver.endSession({ session: this.#publicSession });
      } catch (error) {
        failure = error;
      }
    }
    if (this.#ownsSession) {
      try {
        await destroySessionHandle(this.#driver);
      } catch (error) {
        failure ??= error;
      }
    }
    try {
      await destroyOwner(this.#owner);
    } catch (error) {
      failure ??= error;
    }
    if (failure) throw failure;
  }
}
