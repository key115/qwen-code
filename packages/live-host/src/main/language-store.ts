// 【補足】このファイルの役割: Live Host（macOS 用 Electron アプリ）の UI 表示言語を
// userData 配下の language.json にキャッシュとして読み書きする。
// - readHostLanguage() は起動時に packages/live-host/src/main/index.ts の app.whenReady() から呼ばれ、
//   デーモン（qwen serve）接続前でも前回の言語で UI を表示できるようにする。
// - saveHostLanguage() は index.ts の IPC ハンドラ 'live:set-language' と、デーモンから
//   uiLanguageV1 を受け取ったとき（onSnapshot）に呼ばれる。
// 実際の言語設定の正（authoritative）はデーモン側にあり、このファイルはあくまでローカルキャッシュ。
// theme-store.ts / overlay-position-store.ts と同じ「一時ファイルに書いて rename」方式を採る。
import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import {
  isLiveLanguage,
  liveMessage,
  type LiveLanguage,
} from '@qwen-code/qwen-live/i18n';

// 【補足】language.json を読み、{ language: <有効な言語> } 形式なら その言語を返す。
// ファイルが無い・壊れている・形式不正の場合は既定値 'en' を返す（例外は投げない）。
// `value: unknown` で受けて型ガード isLiveLanguage() で絞り込むのは、JSON.parse の戻り値が
// any になるのを避けるための TypeScript の定石（Java でいう instanceof チェック後のキャストに近い）。
export function readHostLanguage(path: string): LiveLanguage {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const language = (value as Record<string, unknown>).language;
      if (isLiveLanguage(language)) return language;
    }
  } catch {
    // The cache is optional; the connected daemon remains authoritative.
    // このキャッシュは任意のもので、言語設定の正（authoritative）は接続中のデーモンが持つ。
  }
  return 'en';
}

// 【補足】言語設定をアトミックに保存する。手順:
//   1. 不正な言語値なら例外（IPC 経由で任意値が来うるため型があっても実行時に再検証する）
//   2. 親ディレクトリを 0o700（所有者のみ）で作成
//   3. ランダム名の一時ファイルに flag 'wx'（既存なら失敗＝排他作成）・0o600 で書き込み
//   4. renameSync で本来のパスへ置き換え（同一ファイルシステム内の rename はアトミックなので、
//      書き込み途中でクラッシュしても壊れた language.json が残らない）
//   5. finally で一時ファイルを削除（rename 成功時は既に存在しないので unlink は失敗し、無視される）
export function saveHostLanguage(path: string, language: LiveLanguage): void {
  if (!isLiveLanguage(language))
    throw new Error(liveMessage('host.language.invalid'));
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify({ language }), {
      flag: 'wx',
      mode: 0o600,
    });
    renameSync(temporary, path);
  } finally {
    try {
      unlinkSync(temporary);
    } catch {
      /* Rename consumed the temporary file. */
      // rename によって一時ファイルは既に消費（移動）済み。
    }
  }
}
