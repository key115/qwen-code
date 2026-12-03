/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { isScreenDisplayId } from './host/screen-display.js';

// 【補足】このファイルの役割: Live の映像入力で「どのディスプレイ（画面）を使うか」という設定を
// データディレクトリの config.json に保存する。daemon.ts でユーザーが画面を切り替えたときに呼ばれる。
// 既存の設定を壊さないよう、他の項目は保ったまま visualInput.screenDisplayId だけを書き換える。

// 【補足】手順:
// 1. ID の形式を検証し、小文字に正規化する。
// 2. 既存の config.json を読む（先頭の BOM ﻿ は除去）。無ければ空オブジェクト。
//    中身や visualInput がオブジェクトでなければ、壊れた設定を上書きしないよう例外にする。
// 3. 一時ファイル（ランダム名、'wx' = 既存なら失敗、権限 0600）に書いて fsync でディスクへ確定させ、
//    rename で本来のファイルと置き換える（アトミック書き込み。途中でクラッシュしても半端なファイルが残らない）。
// 4. finally で一時ファイルの削除を試みる（rename 成功時は既に無いので失敗を無視）。
// 戻り値は保存した正規化後の ID。
export function persistScreenDisplayPreference(
  dataDir: string,
  value: string,
): string {
  if (!isScreenDisplayId(value)) throw new Error('Invalid screen display ID.');
  const screenDisplayId = value.toLowerCase();
  const path = join(dataDir, 'config.json');
  const content: unknown = existsSync(path)
    ? JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/u, ''))
    : {};
  if (!content || typeof content !== 'object' || Array.isArray(content))
    throw new Error('Invalid Live config.');
  const visualInput = 'visualInput' in content ? content.visualInput : {};
  if (
    !visualInput ||
    typeof visualInput !== 'object' ||
    Array.isArray(visualInput)
  )
    throw new Error('Invalid Live visual input config.');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(
        fd,
        `${JSON.stringify({ ...content, visualInput: { ...visualInput, screenDisplayId } }, null, 2)}\n`,
      );
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } finally {
    try {
      unlinkSync(temporary);
    } catch {
      /* Rename consumed the temporary file. */
      // rename で一時ファイルは既に移動済み（なので削除失敗は想定内）。
    }
  }
  return screenDisplayId;
}
