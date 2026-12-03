/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 秘密情報（MCP の OAuth トークンなど）の保存先を選び、統一 API で
// 読み書きする KeychainService を提供する。
// 1. まず OS ネイティブのキーチェーン（npm パッケージ keytar）を動的に読み込み、実際に
//    書き込み→読み出し→削除して使えるか確認（プローブ）する。
// 2. 使えない場合や環境変数で強制された場合は、暗号化ファイル（fileKeychain.ts の FileKeychain）に
//    フォールバックする。
// 選択結果はサービス名ごとにプロセス内でキャッシュされる。主な利用者は
// mcp/token-storage/keychain-token-storage.ts（new KeychainService(serviceName)）。
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { spawnSync } from 'node:child_process';
import { runLogger } from '../utils/runLogger.js';
import {
  type Keychain,
  KeychainSchema,
  KEYCHAIN_TEST_PREFIX,
} from './keychainTypes.js';
import { isRecord } from '../utils/markdownUtils.js';
import { FileKeychain } from './fileKeychain.js';
import { ENV_FORCE_FILE_STORAGE } from '../config/brand.js';

// 【補足】ファイル保存を強制する環境変数名（config/brand.ts の ENV_FORCE_FILE_STORAGE）。
// 値が 'true' なら OS キーチェーンを一切使わない（CI やヘッドレス環境向け）。
export const FORCE_FILE_STORAGE_ENV_VAR = ENV_FORCE_FILE_STORAGE;

/** Whether the OS keychain must be bypassed in favor of file storage. （OS キーチェーンを使わず、ファイル保存を強制すべきかどうか。） */
export function isForceFileStorageEnabled(): boolean {
  return process.env[FORCE_FILE_STORAGE_ENV_VAR] === 'true';
}

/**
 * One selection per service in this process. The probe writes and removes a
 * real secret, and the file fallback derives its key synchronously, so a
 * storage view created per listed server must not redo either.
 *
 * 日本語
 * サービスごとに、このプロセス内で選択は 1 回だけ行う。プローブは本物の秘密値を書き込んで
 * 削除するし、ファイルフォールバックは鍵を同期的に導出する（重い処理）ため、一覧に並ぶ
 * MCP サーバーごとにストレージを作るたびに、どちらもやり直してはならない。
 * 【補足】KEYCHAIN_RETRY_MS（5 分）: プローブに失敗してファイルに落ちた場合、この時間が
 * 経過したら次回利用時にネイティブキーチェーンを再プローブする（一時的な失敗からの回復用）。
 */
const KEYCHAIN_RETRY_MS = 5 * 60 * 1000;

// 【補足】キャッシュ 1 件分。promise は選択処理そのもの（同時に呼ばれても 1 回だけ実行され、
// 全員が同じ Promise を await する）。settledAt は確定時刻、retryable は再プローブ対象かどうか。
interface KeychainSelection {
  promise: Promise<Keychain | null>;
  settledAt?: number;
  retryable?: boolean;
}

// 【補足】サービス名 → 選択結果のモジュールスコープのキャッシュ（Java の static フィールドに近い）。
const keychainSelections = new Map<string, KeychainSelection>();

/** Drops a cached selection so the next use probes again. （キャッシュ済みの選択を破棄し、次回利用時に再度プローブさせる。引数省略時は全サービス分を破棄。） */
export function resetKeychainSelection(serviceName?: string): void {
  if (serviceName === undefined) keychainSelections.clear();
  else keychainSelections.delete(serviceName);
}

/**
 * Service for interacting with OS-level secure storage (e.g. keytar).
 *
 * 日本語
 * OS レベルの安全なストレージ（例: keytar）とやり取りするサービス。
 */
export class KeychainService {
  /**
   * @param serviceName Unique identifier for the app in the OS keychain. （OS キーチェーン内でアプリを一意に識別する名前。）
   */
  constructor(private readonly serviceName: string) {}

  // 【補足】ネイティブでもファイルでも、何らかのバックエンドが選べれば true。
  // 現在の実装では最終的に FileKeychain に落ちるため、通常は常に true になる。
  async isAvailable(): Promise<boolean> {
    return (await this.getKeychain()) !== null;
  }

  /**
   * Returns true if the service is using the encrypted file fallback backend.
   *
   * 日本語
   * 暗号化ファイルのフォールバック・バックエンドを使っているなら true を返す。
   */
  async isUsingFileFallback(): Promise<boolean> {
    const keychain = await this.getKeychain();
    return keychain instanceof FileKeychain;
  }

  /**
   * Retrieves a secret for the given account.
   *
   * 日本語
   * 指定アカウントの秘密値を取得する（無ければ null）。
   * @throws Error if the keychain is unavailable. （キーチェーンが利用できない場合。）
   */
  async getPassword(account: string): Promise<string | null> {
    const keychain = await this.getKeychainOrThrow();
    return keychain.getPassword(this.serviceName, account);
  }

  /**
   * Securely stores a secret.
   *
   * 日本語
   * 秘密値を安全に保存する。
   * 【補足】beforeWrite は実際の書き込み直前に呼ばれるコールバック。FileKeychain の場合は
   * ファイルロック取得後など書き込み処理の内部で呼ばれ、それ以外は書き込み前に単に呼ばれる。
   * @throws Error if the keychain is unavailable. （キーチェーンが利用できない場合。）
   */
  async setPassword(
    account: string,
    value: string,
    beforeWrite?: () => void,
  ): Promise<void> {
    const keychain = await this.getKeychainOrThrow();
    if (keychain instanceof FileKeychain && beforeWrite) {
      await keychain.setPassword(this.serviceName, account, value, beforeWrite);
    } else {
      beforeWrite?.();
      await keychain.setPassword(this.serviceName, account, value);
    }
  }

  /**
   * Removes a secret from the keychain.
   *
   * 日本語
   * キーチェーンから秘密値を削除する。
   * @returns true if the secret was deleted, false otherwise. （削除できたら true、そうでなければ false。）
   * @throws Error if the keychain is unavailable. （キーチェーンが利用できない場合。）
   */
  async deletePassword(account: string): Promise<boolean> {
    const keychain = await this.getKeychainOrThrow();
    return keychain.deletePassword(this.serviceName, account);
  }

  /**
   * Lists all account/secret pairs stored under this service.
   *
   * 日本語
   * このサービス配下に保存された全アカウント/秘密値の組を列挙する。
   * @throws Error if the keychain is unavailable. （キーチェーンが利用できない場合。）
   */
  async findCredentials(): Promise<
    Array<{ account: string; password: string }>
  > {
    const keychain = await this.getKeychainOrThrow();
    return keychain.findCredentials(this.serviceName);
  }

  private async getKeychainOrThrow(): Promise<Keychain> {
    const keychain = await this.getKeychain();
    if (!keychain) {
      throw new Error('Keychain is not available');
    }
    return keychain;
  }

  // 【補足】キャッシュを考慮してバックエンドを選ぶ。処理の流れ:
  // 1. キャッシュがあり、再試行期限（5 分）に達していなければその Promise をそのまま返す。
  // 2. 期限切れかつ retryable（プローブ失敗でファイルに落ちた）ならキャッシュを捨てる。
  // 3. initializeKeychain() を開始し、その Promise を即座にキャッシュへ登録する
  //    （await 前に登録するので、並行呼び出しでもプローブは 1 回で済む）。
  private getKeychain(): Promise<Keychain | null> {
    const cached = keychainSelections.get(this.serviceName);
    if (cached !== undefined) {
      const retryDue =
        cached.settledAt !== undefined &&
        cached.retryable === true &&
        Date.now() - cached.settledAt >= KEYCHAIN_RETRY_MS;
      if (!retryDue) return cached.promise;
      keychainSelections.delete(this.serviceName);
    }
    const selection: KeychainSelection = { promise: Promise.resolve(null) };
    selection.promise = this.initializeKeychain().then((keychain) => {
      selection.settledAt = Date.now();
      // A forced file backend is policy; only a failed probe is retryable.
      // 強制されたファイルバックエンドはポリシー（設定）なので再試行しない。再試行するのはプローブ失敗のみ。
      selection.retryable =
        keychain instanceof FileKeychain && !isForceFileStorageEnabled();
      return keychain;
    });
    keychainSelections.set(this.serviceName, selection);
    return selection.promise;
  }

  // High-level orchestration of the loading and testing cycle.
  // 読み込みとテストのサイクル全体を取りまとめる上位の処理。
  private async initializeKeychain(): Promise<Keychain | null> {
    const forceFileStorage = isForceFileStorageEnabled();

    // Try to get the native OS keychain unless file storage is requested.
    // ファイル保存が要求されていなければ、OS ネイティブのキーチェーン取得を試みる。
    const nativeKeychain = forceFileStorage
      ? null
      : await this.getNativeKeychain();

    if (nativeKeychain) {
      return nativeKeychain;
    }

    // If native failed or was skipped, return the secure file fallback.
    // ネイティブが失敗またはスキップされた場合は、安全なファイルフォールバックを返す。
    runLogger.log('Using FileKeychain fallback for secure storage.');
    return new FileKeychain();
  }

  /**
   * Attempts to load and verify the native keychain module (keytar).
   *
   * 日本語
   * ネイティブのキーチェーンモジュール（keytar）を読み込み、動作確認を試みる。
   * 失敗した場合は例外を投げず null を返す（呼び出し側がファイルにフォールバックする）。
   */
  private async getNativeKeychain(): Promise<Keychain | null> {
    try {
      const keychainModule = await this.loadKeychainModule();
      if (!keychainModule) {
        return null;
      }

      // Probing macOS prevents process-blocking popups when no keychain exists.
      // macOS では事前にプローブしておくことで、キーチェーンが存在しない場合に
      // プロセスをブロックするポップアップが出るのを防ぐ。
      if (os.platform() === 'darwin' && !this.isMacOSKeychainAvailable()) {
        runLogger.log(
          'MacOS default keychain not found; skipping functional verification.',
        );
        return null;
      }

      if (await this.isKeychainFunctional(keychainModule)) {
        return keychainModule;
      }

      runLogger.log('Keychain functional verification failed');
      return null;
    } catch (error) {
      // Avoid logging full error objects to prevent PII exposure.
      // 個人情報（PII）の露出を防ぐため、エラーオブジェクト全体はログに出さない。
      const message = error instanceof Error ? error.message : String(error);
      runLogger.log('Keychain initialization encountered an error:', message);
      return null;
    }
  }

  // Low-level dynamic loading and structural validation.
  // 低レベルの動的ロードと構造（形状）検証。
  // 【補足】keytar はネイティブアドオンで、環境によってはインストールされていない・ビルドに失敗している
  // ことがある。静的 import だとこのファイル自体が読み込めなくなるため、変数経由の動的 import() にして
  // 失敗を getNativeKeychain() の catch で吸収する。ESM/CJS 相互運用で default に本体が入る場合もあるので
  // module['default'] を優先して取り出している。
  private async loadKeychainModule(): Promise<Keychain | null> {
    const moduleName = 'keytar';
    const module: unknown = await import(moduleName);
    const potential = (isRecord(module) && module['default']) || module;

    const result = KeychainSchema.safeParse(potential);
    if (result.success) {
      return potential as Keychain;
    }

    runLogger.log(
      'Keychain module failed structural validation:',
      result.error.flatten().fieldErrors,
    );
    return null;
  }

  // Performs a set-get-delete cycle to verify keychain functionality.
  // set → get → delete の一連の操作を行い、キーチェーンが実際に機能するか確認する。
  // 【補足】ランダムなテスト用アカウント名を使うので、既存の秘密値を上書きする心配はない。
  private async isKeychainFunctional(keychain: Keychain): Promise<boolean> {
    const testAccount = `${KEYCHAIN_TEST_PREFIX}${crypto.randomBytes(8).toString('hex')}`;
    const testPassword = 'test';

    await keychain.setPassword(this.serviceName, testAccount, testPassword);
    const retrieved = await keychain.getPassword(this.serviceName, testAccount);
    const deleted = await keychain.deletePassword(
      this.serviceName,
      testAccount,
    );

    return deleted && retrieved === testPassword;
  }

  /**
   * MacOS-specific check to detect if a default keychain is available.
   *
   * 日本語
   * macOS 固有のチェック: 既定のキーチェーンが利用可能かを検出する。
   */
  private isMacOSKeychainAvailable(): boolean {
    // Probing via the `security` CLI avoids a blocking OS-level popup that
    // occurs when calling keytar without a configured keychain.
    // `security` CLI で調べることで、キーチェーン未設定のまま keytar を呼んだときに
    // 発生する OS レベルのブロッキングなポップアップを避けられる。
    const result = spawnSync('security', ['default-keychain'], {
      encoding: 'utf8',
      // We pipe stdout to read the path, but ignore stderr to suppress
      // "keychain not found" errors from polluting the terminal.
      // パスを読むため stdout はパイプで受け取るが、stderr は無視して
      // "keychain not found" エラーで端末が汚れないようにする。
      stdio: ['ignore', 'pipe', 'ignore'],
    });

    // If the command fails or lacks output, no default keychain is configured.
    // コマンドが失敗した、または出力が無い場合は、既定のキーチェーンが設定されていない。
    if (result.error || result.status !== 0 || !result.stdout) {
      return false;
    }

    // Validate that the returned path string is not empty.
    // 返されたパス文字列が空でないことを確認する。
    const trimmed = result.stdout.trim();
    if (!trimmed) {
      return false;
    }

    // The output usually contains the path wrapped in double quotes.
    // 出力は通常、パスがダブルクォートで囲まれた形になっている。
    const match = trimmed.match(/"(.*)"/);
    const keychainPath = match ? match[1] : trimmed;

    // Finally, verify the path exists on disk to ensure it's not a stale reference.
    // 最後に、古い参照でないことを確かめるため、パスがディスク上に存在するか確認する。
    return !!keychainPath && fs.existsSync(keychainPath);
  }
}
