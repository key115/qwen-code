/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンの機能タグ（capabilities）と開発者ドキュメントの
// 整合性を保つ「契約テスト」。capabilities.ts の登録内容とドキュメント
// （docs/developers/qwen-serve-protocol.md, docs/developers/daemon/00-index.md）が食い違うと失敗する。
// 機能タグはクライアントが「このデーモンは何ができるか」を判断するために /capabilities で
// 広告（advertise）されるもので、条件付きタグは実行環境の設定によって出たり出なかったりする。
// 後半の it 群は getAdvertisedServeFeatures() が条件に応じて正しいタグを広告するかを確認する。
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CONDITIONAL_SERVE_FEATURES,
  getAdvertisedServeFeatures,
  hostedPersonaServeFeatures,
  SERVE_CAPABILITY_REGISTRY,
  SERVE_PROTOCOL_VERSION,
} from './capabilities.js';

// 【補足】ドキュメント内で条件付き機能タグの表を囲む HTML コメントの目印。
const START = '<!-- conditional-serve-features:start -->';
const END = '<!-- conditional-serve-features:end -->';

describe('conditional serve capability documentation', () => {
  // 【補足】ドキュメントの目印の間にある表から `タグ名` を抜き出し、重複がなく、
  // CONDITIONAL_SERVE_FEATURES のキー集合と完全一致することを確認する。
  // process.cwd() は packages/cli（テストの実行ディレクトリ）なので ../../docs でリポジトリ直下の docs を指す。
  it('documents exactly the conditional feature registry keys', async () => {
    const protocol = await readFile(
      resolve(process.cwd(), '../../docs/developers/qwen-serve-protocol.md'),
      'utf8',
    );
    const starts = protocol.split(START).length - 1;
    const ends = protocol.split(END).length - 1;
    expect({ starts, ends }).toEqual({ starts: 1, ends: 1 });

    const table = protocol.slice(
      protocol.indexOf(START) + START.length,
      protocol.indexOf(END),
    );
    // 【補足】行頭の `| \`tag\` |` 形式のセルにマッチする正規表現（g: 全件, m: 行単位の ^）。
    const documented = [...table.matchAll(/^\|\s*`([^`]+)`\s*\|/gm)].map(
      ([, tag]) => tag,
    );
    expect(documented).toHaveLength(new Set(documented).size);
    expect([...documented].sort()).toEqual(
      [...CONDITIONAL_SERVE_FEATURES.keys()].sort(),
    );
  });

  // 【補足】インデックス文書にはプロトコルバージョンを記載し、変わりやすい「登録タグ数」などの
  // 数値は書かない（書くとタグ追加のたびに文書が古くなる）ことを確認。
  it('keeps volatile capability totals out of the daemon index', async () => {
    const index = await readFile(
      resolve(process.cwd(), '../../docs/developers/daemon/00-index.md'),
      'utf8',
    );
    expect(index).toContain(
      `SERVE_PROTOCOL_VERSION = '${SERVE_PROTOCOL_VERSION}'`,
    );
    expect(index).not.toMatch(/\d+ (?:registered|conditional) tags/);
  });
});

// 【補足】ユーザースキル有効化の設定を永続化できる環境でのみ user_skill_activation を広告する。
it('advertises User Skill activation only when persistence is available', () => {
  expect(getAdvertisedServeFeatures()).not.toContain('user_skill_activation');
  expect(
    getAdvertisedServeFeatures(undefined, {
      userSkillActivationAvailable: true,
    }),
  ).toContain('user_skill_activation');
});

// 【補足】ランタイム停止（workspace_runtime_stop）は、ランタイムがあるだけでは不十分で、
// 停止を管理できる条件（workspaceRuntimeStopAvailable）が揃ったときだけ広告する。
it('advertises runtime stop only with its complete management predicate', () => {
  expect(getAdvertisedServeFeatures()).not.toContain('workspace_runtime_stop');
  expect(
    getAdvertisedServeFeatures(undefined, { workspaceRuntimeAvailable: true }),
  ).not.toContain('workspace_runtime_stop');
  expect(
    getAdvertisedServeFeatures(undefined, {
      workspaceRuntimeStopAvailable: true,
    }),
  ).toContain('workspace_runtime_stop');
});

// 【補足】ワークスペースの並び順（workspace_order）は永続的なワークスペース登録がある場合だけ広告する。
it('advertises workspace order only with persistent workspace storage', () => {
  expect(getAdvertisedServeFeatures()).not.toContain('workspace_order');
  expect(
    getAdvertisedServeFeatures(undefined, {
      persistentWorkspaceRegistrationAvailable: true,
    }),
  ).toContain('workspace_order');
});

// 【補足】セッション一覧の一括取得（session_catalog_batch）は単一・複数ワークスペースどちらでも常に広告する。
it('advertises batched session catalogs for single and multiple workspaces', () => {
  expect(getAdvertisedServeFeatures()).toContain('session_catalog_batch');
  expect(
    getAdvertisedServeFeatures(undefined, { workspaceRuntimeAvailable: true }),
  ).toContain('session_catalog_batch');
});

it('advertises batched workspace live-state snapshots', () => {
  expect(getAdvertisedServeFeatures()).toContain(
    'workspace_session_live_state_batch',
  );
});

it('derives the hosted persona tags from the registry, never a hand list', () => {
  // The Java client hard-refuses a Harness omitting
  // managed_session_journal_delta_v1, so the persona's wire list is
  // load-bearing: pin exactly these two, and pin the DERIVATION — a tag
  // joins the persona only by gating its Map entry on the hostedHarness
  // toggle, which is what each registry predicate already says.
  //
  // 日本語
  // Java クライアントは managed_session_journal_delta_v1 を省いた Harness を問答無用で拒否するので、
  // ペルソナ（ホスト型 Harness として振る舞うときの機能一覧）のワイヤ上のリストは重要な意味を持つ。
  // ちょうどこの 2 つであることを固定し、さらにその「導出方法」も固定する — タグがペルソナに
  // 加わるのは、その Map エントリを hostedHarness トグルで条件付けた場合だけであり、
  // それは各レジストリの述語（predicate）が既に表しているとおりである。
  // 【補足】つまり手書きのリストではなく、SERVE_CAPABILITY_REGISTRY の hostedPersona: true から
  // 導出されていることを、下の filter で二重に確認している。
  expect(hostedPersonaServeFeatures().sort()).toEqual([
    'hosted_harness_private_v1',
    'managed_session_journal_delta_v1',
  ]);
  const personaTagged = [...CONDITIONAL_SERVE_FEATURES.keys()]
    .filter(
      (feature) =>
        (
          SERVE_CAPABILITY_REGISTRY[feature] as
            | { hostedPersona?: boolean }
            | undefined
        )?.hostedPersona === true,
    )
    .sort();
  expect(personaTagged).toEqual([
    'hosted_harness_private_v1',
    'managed_session_journal_delta_v1',
  ]);
});
