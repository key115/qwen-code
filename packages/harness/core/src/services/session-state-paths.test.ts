/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  getSessionStateDir,
  getSessionStatePath,
} from './session-state-paths.js';
import { CONFIG_DIR } from '../utils/paths.js';

// 【補足】このファイルの役割: session-state-paths.ts の getSessionStateDir() /
// getSessionStatePath() が、セッション状態ファイル（state.json）の保存先を
// 「<設定ホーム>/projects/<プロジェクトパスを変換した名前>/<セッションID>/state.json」
// という規則で組み立てることを検証する単体テスト。
// 保存先は session-state-store.ts の SessionStateStore が読み書きに使うため、
// 規則が変わると既存セッションの状態（使用量・クレジット等）を再開時に見つけられなくなる。

describe('session state path helpers', () => {
  // 【補足】プロジェクトルート '/workspace/demo' が区切り文字を '-' に置き換えた
  // '-workspace-demo' というディレクトリ名に変換されること（transcript-paths.ts の
  // getTranscriptProjectDir() の規則）と、その下にセッション ID のディレクトリ、
  // さらに state.json が置かれることを確認する。
  // path.join で期待値を作るので、OS ごとの区切り文字の違いにも追従する。
  it('builds session state paths under a session directory', () => {
    const configHome = `/tmp/${CONFIG_DIR}`;
    const projectRoot = '/workspace/demo';

    expect(getSessionStateDir(projectRoot, 'session-123', configHome)).toBe(
      path.join(configHome, 'projects', '-workspace-demo', 'session-123'),
    );
    expect(getSessionStatePath(projectRoot, 'session-123', configHome)).toBe(
      path.join(
        configHome,
        'projects',
        '-workspace-demo',
        'session-123',
        'state.json',
      ),
    );
  });
});
