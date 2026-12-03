/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { hasRootlessMarker } from './container-runtime.js';

// 【補足】このファイルの役割: container-runtime.ts の hasRootlessMarker() の単体テスト。
// Docker / Podman の `info` コマンドの JSON 出力から「ルートレス（rootless）モードか」を判定する関数で、
// 呼び出し元 packages/core/src/services/container-execution-environment.ts は、
// ルートレスでなければ `--user <uid>:<gid>` による UID マッピングを付ける。
// 誤って true と判定すると UID マッピングが外れ、コンテナ内で作ったファイルの所有者がおかしくなるため、
// 「信頼できる決まった場所のフィールドだけを根拠にする」ことを両方向から検証している。
// it.each は同じテストを入力ごとに繰り返す仕組み（JUnit の @ParameterizedTest に相当）。%j / %s はテスト名への埋め込み。

describe('rootless runtime metadata', () => {
  // 【補足】true になるべき 3 形式: Docker の SecurityOptions、Podman の大文字キー / 小文字キー。
  it.each([
    { SecurityOptions: ['name=seccomp', 'name=rootless'] },
    { Host: { Security: { Rootless: true } } },
    { host: { security: { rootless: true } } },
  ])('accepts authoritative rootless fields: %j', (info) => {
    expect(hasRootlessMarker(JSON.stringify(info, null, 2))).toBe(true);
  });

  // 【補足】false になるべき入力: 空文字・非 JSON・null・配列・空オブジェクト、
  // および無関係な場所（Labels / Plugins / Registries）にある "rootless"、
  // 型が違う値（配列でなく文字列、boolean でなく文字列 "true"）、明示的な false。
  // これらはすべて「UID マッピングを維持する」（=ルートレスではない）扱いになる。
  it.each([
    '',
    'not JSON',
    'null',
    '[]',
    '{}',
    '{"Labels":["name=rootless"],"SecurityOptions":["name=seccomp"]}',
    '{"Plugins":{"Rootless":true}}',
    '{"Registries":{"rootless":true}}',
    '{"SecurityOptions":"name=rootless"}',
    '{"Host":{"Security":{"Rootless":"true"}}}',
    '{"host":{"security":{"rootless":false}}}',
  ])('retains UID mapping for absent or unrelated markers: %s', (info) => {
    expect(hasRootlessMarker(info)).toBe(false);
  });
});
