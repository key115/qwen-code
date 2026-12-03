/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 設定ファイルへの書き込みを、同じプロセス内で同じファイルを
// 読んでいる全ての読み込み元（settingsFileSource.ts の SettingsFileSource 等）へ知らせる
// 簡易イベントバス（Observer パターン）。
// - 発行側: settingsPersistence.ts（ロック付き再読み込み＋アトミック書き込みの直後に publish する）
// - 購読側: settingsFileSource.ts（registerSettingsWriteObserver(this) で自身を登録し、
//   キャッシュしている生テキストを更新/無効化する）
// これがないと、書き込んだ直後でも別の読み込み元が古いキャッシュ（TTL 10 秒）を返してしまう。

/** Connect file transactions to every live process-owned Settings source store. */
// ファイルトランザクションを、プロセスが管理する稼働中のすべての設定読み込み元ストアに結び付ける。
// 【補足】onSettingsFileWritten の引数: rawJson は書き込んだ後のファイル内容、changed は
// 実際にディスク内容が変わったか、writeId は書き込みの識別子（自分の書き込みを判別する用途と【推測】）。
// onSettingsFileInvalidated は「書き込み後の内容が分からないのでキャッシュを捨てて再読込せよ」という通知。
export interface SettingsWriteObserver {
  onSettingsFileWritten(
    path: string,
    rawJson: string | undefined,
    changed: boolean,
    writeId?: string,
  ): void;
  onSettingsFileInvalidated?(path: string): void;
}

// 【補足】購読者は WeakRef（弱参照、Java の WeakReference に相当）で保持する。
// ここに強参照で残すと、不要になった読み込み元がガベージコレクションされずメモリリークするため。
// 回収済みの参照は publish 時に deref() が undefined を返すので、その場で集合から取り除く。
const observers = new Set<WeakRef<SettingsWriteObserver>>();

// 【補足】購読者を登録し、登録解除用の関数を返す（呼ぶと購読をやめる）。
export function registerSettingsWriteObserver(
  observer: SettingsWriteObserver,
): () => void {
  const reference = new WeakRef(observer);
  observers.add(reference);
  return () => observers.delete(reference);
}

// 【補足】書き込み完了を全購読者に通知する。
export function publishSettingsFileWrite(
  path: string,
  rawJson: string | undefined,
  changed: boolean,
  writeId?: string,
): void {
  for (const reference of observers) {
    const observer = reference.deref();
    if (!observer) {
      observers.delete(reference);
      continue;
    }
    try {
      observer.onSettingsFileWritten(path, rawJson, changed, writeId);
    } catch {
      // The file was already committed; observer errors cannot fail the write.
      // ファイルへの書き込みはすでに確定している。オブザーバーのエラーで書き込み失敗にしない。
    }
  }
}

// 【補足】キャッシュの無効化を全購読者に通知する。settingsPersistence.ts で、
// 書き込み後の内容で読み込み元を更新できなかった（エラー時など）場合に使われる。
export function publishSettingsFileInvalidation(path: string): void {
  for (const reference of observers) {
    const observer = reference.deref();
    if (!observer) {
      observers.delete(reference);
      continue;
    }
    try {
      observer.onSettingsFileInvalidated?.(path);
    } catch {
      // Invalidation is best-effort and must not replace the persistence error.
      // 無効化は可能な範囲で行い、その失敗で元の永続化エラーを上書きしない。
    }
  }
}
