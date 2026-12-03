/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OS ネイティブのキーチェーン（macOS Keychain、Windows 資格情報マネージャー、
// libsecret 等。keytar 経由）が使えない環境向けの代替実装。認証トークンなどの秘密情報を、
// 設定ディレクトリ内の暗号化 JSON ファイル（<config>/<prefix>-credentials.json）に保存する。
// 呼び出し元: ./keychainService.ts の initializeKeychain()（ネイティブが失敗または
// ファイル保存が強制されたときに new FileKeychain() する）。
// データ構造: { [service]: { [account]: password } } を JSON 化して AES-256-GCM で暗号化。
// 【注意】暗号鍵は固定文字列とローカルのソルトから導出するため、同じマシンのファイルを読める者には
// 復号可能。目的は「平文で置かない」程度の保護であり、OS キーチェーンほど強固ではない。

import {
  promises as fs,
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
} from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import type { Keychain } from './keychainTypes.js';
import { getConfigHomeDir } from '../utils/paths.js';
import { withFileLock } from '../utils/fileLock.js';
import { writeFileAtomic } from '../utils/fileWriteUtils.js';
import { BRAND_KEYCHAIN_PREFIX } from '../config/brand.js';

// 【補足】鍵導出に使うソルトのバイト数。
const SALT_LENGTH = 32;

// 【補足】Keychain インターフェース（./keychainTypes.ts）のファイル実装。
// コンストラクタで鍵を同期的に導出する（scryptSync は CPU を使う重い処理だが 1 回だけ）。
export class FileKeychain implements Keychain {
  private readonly tokenFilePath: string;
  private readonly saltFilePath: string;
  private readonly encryptionKey: Buffer;

  constructor() {
    const configDir = getConfigHomeDir();
    this.tokenFilePath = path.join(
      configDir,
      `${BRAND_KEYCHAIN_PREFIX}-credentials.json`,
    );
    this.saltFilePath = path.join(configDir, '.keychain-salt');
    this.encryptionKey = this.deriveEncryptionKey();
  }

  // 【補足】ソルトファイル（<config>/.keychain-salt）を読み、無ければランダム生成して保存する。
  // ソルトが変わると鍵も変わり既存の資格情報ファイルが復号できなくなるため、一度作ったら使い回す。
  // mode 0o700/0o600 は「所有者のみ読み書き可能」の Unix パーミッション（8 進数リテラル）。
  private getOrCreateSalt(): Buffer {
    if (existsSync(this.saltFilePath)) {
      return readFileSync(this.saltFilePath);
    }
    const salt = crypto.randomBytes(SALT_LENGTH);
    const dir = path.dirname(this.saltFilePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(this.saltFilePath, salt, { mode: 0o600 });
    return salt;
  }

  // 【補足】scrypt（意図的に計算コストの高い鍵導出関数）で 32 バイト = 256 ビットの AES 鍵を作る。
  private deriveEncryptionKey(): Buffer {
    const salt = this.getOrCreateSalt();
    return crypto.scryptSync(`${BRAND_KEYCHAIN_PREFIX}-credentials`, salt, 32);
  }

  // 【補足】AES-256-GCM で暗号化し、`iv:authTag:暗号文`（いずれも 16 進文字列）の形式で返す。
  // - iv（初期化ベクトル）: 毎回ランダムな 16 バイト。同じ平文でも暗号文が毎回変わる
  // - authTag（認証タグ）: 改ざん検知用。復号時に一致しないと例外になる
  private encrypt(text: string): string {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.encryptionKey, iv);

    let encrypted = cipher.update(text, 'utf8', 'hex');
    encrypted += cipher.final('hex');

    const authTag = cipher.getAuthTag();

    return iv.toString('hex') + ':' + authTag.toString('hex') + ':' + encrypted;
  }

  // 【補足】encrypt() の逆。形式が 3 分割できない、または認証タグが一致しない
  // （改ざん・別の鍵で暗号化された）場合は例外を投げる。
  private decrypt(encryptedData: string): string {
    const parts = encryptedData.split(':');
    if (parts.length !== 3) {
      throw new Error('Invalid encrypted data format');
    }

    const iv = Buffer.from(parts[0], 'hex');
    const authTag = Buffer.from(parts[1], 'hex');
    const encrypted = parts[2];

    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      this.encryptionKey,
      iv,
    );
    decipher.setAuthTag(authTag);

    let decrypted = decipher.update(encrypted, 'hex', 'utf8');
    decrypted += decipher.final('utf8');

    return decrypted;
  }

  private async ensureDirectoryExists(): Promise<void> {
    const dir = path.dirname(this.tokenFilePath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  }

  // 【補足】資格情報ファイルを読み込んで復号し、オブジェクトとして返す。
  // - ファイルが無い（ENOENT）→ 空オブジェクト（まだ何も保存していない）
  // - 形式不正・認証失敗（ソルトが変わった、ファイルが壊れた等）→ 削除/リネームを促す分かりやすいエラーに変換
  // - その他のエラー → そのまま再送出
  // `Record<string, Record<string, string>>` は Java の Map<String, Map<String, String>> に相当する型。
  private async loadData(): Promise<Record<string, Record<string, string>>> {
    try {
      const data = await fs.readFile(this.tokenFilePath, 'utf-8');
      const decrypted = this.decrypt(data);
      return JSON.parse(decrypted) as Record<string, Record<string, string>>;
    } catch (error: unknown) {
      const err = error as NodeJS.ErrnoException & { message?: string };
      if (err.code === 'ENOENT') {
        return {};
      }
      if (
        err.message?.includes('Invalid encrypted data format') ||
        err.message?.includes(
          'Unsupported state or unable to authenticate data',
        )
      ) {
        throw new Error(
          `Corrupted credentials file detected at: ${this.tokenFilePath}\n` +
            `Please delete or rename this file to resolve the issue.`,
        );
      }
      throw error;
    }
  }

  // 【補足】データを暗号化してアトミックに書き込む（一時ファイルに書いてからリネームするため、
  // 書き込み途中で落ちても壊れたファイルが残らない）。
  // assertHeld は書き込み直前に「ファイルロックをまだ保持しているか」を確認するコールバックで、
  // 渡された場合のみ beforeWrite として設定する（`...(条件 ? {...} : {})` は条件付きでプロパティを足す書き方）。
  private async saveData(
    data: Record<string, Record<string, string>>,
    assertHeld?: () => void,
  ): Promise<void> {
    await this.ensureDirectoryExists();
    const json = JSON.stringify(data, null, 2);
    await writeFileAtomic(this.tokenFilePath, this.encrypt(json), {
      encoding: 'utf-8',
      mode: 0o600,
      ...(assertHeld ? { beforeWrite: assertHeld } : {}),
    });
  }

  // 【補足】service/account に対応する秘密情報を返す。無ければ null。
  // `data[service]?.[account]` はオプショナルチェーンで、service が無くても例外にならず undefined になる。
  async getPassword(service: string, account: string): Promise<string | null> {
    const data = await this.loadData();
    return data[service]?.[account] ?? null;
  }

  async setPassword(
    service: string,
    account: string,
    password: string,
    beforeWrite?: () => void,
  ): Promise<void> {
    // Read, change and write as one step, so a change from another process
    // in between is not lost.
    //
    // 日本語
    // 読み込み・変更・書き込みを 1 つの手順として行う。これにより、その間に別プロセスが
    // 加えた変更が失われない（ロックが無いと、後から書いた側が先の変更を上書きして消してしまう）。
    // 【補足】beforeWrite は呼び出し側が書き込み直前に差し込める任意の確認処理。
    await withFileLock(this.tokenFilePath, async (assertHeld) => {
      const data = await this.loadData();
      if (!data[service]) {
        data[service] = {};
      }
      data[service][account] = password;
      await this.saveData(data, () => {
        assertHeld();
        beforeWrite?.();
      });
    });
  }

  // 【補足】秘密情報を削除する。削除できたら true、元から無ければ false。
  // 処理本体はファイルロックの内側で deletePasswordUnlocked() が行う。
  async deletePassword(service: string, account: string): Promise<boolean> {
    return withFileLock(this.tokenFilePath, (assertHeld) =>
      this.deletePasswordUnlocked(service, account, assertHeld),
    );
  }

  // 【補足】ロック取得済みの前提で削除を行う。
  // service 配下が空になれば service ごと消し、全体が空になればファイル自体を削除する
  // （空の暗号化ファイルを残さない）。
  private async deletePasswordUnlocked(
    service: string,
    account: string,
    assertHeld: () => void,
  ): Promise<boolean> {
    const data = await this.loadData();
    if (data[service] && account in data[service]) {
      delete data[service][account];

      if (Object.keys(data[service]).length === 0) {
        delete data[service];
      }

      assertHeld();
      if (Object.keys(data).length === 0) {
        try {
          await fs.unlink(this.tokenFilePath);
        } catch (error: unknown) {
          const err = error as NodeJS.ErrnoException;
          if (err.code !== 'ENOENT') {
            throw error;
          }
        }
      } else {
        await this.saveData(data, assertHeld);
      }
      return true;
    }
    return false;
  }

  // 【補足】ある service に保存されている全 account とその秘密情報を配列で返す。
  async findCredentials(
    service: string,
  ): Promise<Array<{ account: string; password: string }>> {
    const data = await this.loadData();
    const serviceData = data[service] || {};
    return Object.entries(serviceData).map(([account, password]) => ({
      account,
      password,
    }));
  }
}
