// 【補足】このファイルの役割: Live Host の UI テーマ設定（'system' / 'light' / 'dark' 等の LiveTheme）を
// userData 配下の theme.json に永続化する。
// - readHostTheme() は packages/live-host/src/main/index.ts の app.whenReady() で起動時に読み込まれ、
//   Electron の nativeTheme.themeSource に反映される。
// - saveHostTheme() は index.ts の IPC ハンドラ 'live:set-theme'（設定パネルでの切替）から呼ばれる。
// 言語（language-store.ts）と違いテーマはデーモン側に正があるわけではなく、ここが唯一の保存先。
// 書き込みは「一時ファイル → rename」のアトミック更新方式（language-store.ts と同じ）。
import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { isLiveTheme, type LiveTheme } from '../shared/theme.ts';

// 【補足】theme.json を読んで有効なテーマを返す。`'theme' in value` はプロパティ存在チェックで、
// TypeScript ではこれにより value.theme へのアクセスが型的に許可される（in 演算子による型の絞り込み）。
// 読めない・不正な場合は 'system'（OS の外観設定に追従）を返す。
export function readHostTheme(path: string): LiveTheme {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (
      value &&
      typeof value === 'object' &&
      'theme' in value &&
      isLiveTheme(value.theme)
    )
      return value.theme;
  } catch {
    /* Missing or corrupt UI preference falls back to the system. */
    // UI 設定ファイルが無い・壊れている場合はシステム設定（'system'）にフォールバックする。
  }
  return 'system';
}

// 【補足】テーマをアトミックに保存する。ディレクトリは 0o700、ファイルは 0o600（所有者のみ読み書き）。
// 'wx' フラグで一時ファイルを排他作成し、rename で置き換える。finally の unlink は
// rename 失敗時に一時ファイルを掃除するためのもの（成功時は対象が無く例外を握りつぶす）。
export function saveHostTheme(path: string, theme: LiveTheme): void {
  if (!isLiveTheme(theme)) throw new TypeError('Invalid Host theme');
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify({ theme }), {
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
