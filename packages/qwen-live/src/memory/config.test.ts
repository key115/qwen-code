/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MEMORY_CONFIG,
  deriveMemoryBaseUrl,
  initialMemoryConfig,
  resolveMemoryConfig,
  validateMemoryBaseUrl,
} from './config.js';

// 【補足】このファイルの役割: 記憶（memory）機能の設定処理（memory/config.ts）のテスト。
// resolveMemoryConfig(raw, dataDir, configPath) は config.json の `memory` セクション（raw）を
// 既定値 DEFAULT_MEMORY_CONFIG とマージしつつ厳格に検証する関数で、loadConfig() などから呼ばれる。
// 設定ミスを黙って既定値に置き換えると「記憶が効かない」等の原因不明な不具合になるため、
// 未知のキー・型違い・範囲外・項目間の矛盾はすべて例外にする方針であることを、ここで網羅的に確認する。
// 後半では Realtime API の WebSocket URL から記憶用 HTTP エンドポイントを導出する処理も検証する。

// 【補足】テスト用の仮データディレクトリ（実際には作成しない）と、引数を省略できるラッパー関数。
const dataDir = join(tmpdir(), 'qwen-memory-config-tests');
const resolve = (raw?: unknown) =>
  resolveMemoryConfig(raw, dataDir, join(dataDir, 'config.json'));

describe('memory configuration', () => {
  // 【補足】何も指定しないときの既定値を確認する:
  // テキスト記憶は有効、画面観察（observer）は明示的に有効化が必要（オプトイン。画面を LLM に送るため）、
  // 保存先は <dataDir>/memories。さらに、返された設定を書き換えても次回の resolve() や
  // DEFAULT_MEMORY_CONFIG に影響しない（既定値オブジェクトを共有せずコピーしている）ことも確かめる。
  it('enables textual memory by default and keeps visual observation opt-in under the data directory', () => {
    const config = resolve();
    expect(config).toMatchObject({
      enabled: true,
      defaultId: 'default',
      dir: join(dataDir, 'memories'),
      updater: { enabled: true, model: 'qwen3.7-plus' },
      observer: { enabled: false, model: 'qwen3.7-plus' },
    });
    config.retrieve.topK = 15;
    expect(resolve().retrieve.topK).toBe(3);
    expect(DEFAULT_MEMORY_CONFIG.retrieve.topK).toBe(3);
  });

  // 【補足】observer.model を省略すると updater.model を引き継ぎ、明示した場合はその値を使う。
  // initialMemoryConfig()（init ウィザード用）は observer.model を書かないので、
  // 後で updater のモデルだけ変えれば observer も追従する、という設計を確認する。
  it('inherits an omitted observer model without overriding an explicit model', () => {
    expect(
      resolve({ updater: { model: 'custom-updater' } }).observer.model,
    ).toBe('custom-updater');
    expect(
      resolve({
        updater: { model: 'custom-updater' },
        observer: { model: 'custom-observer' },
      }).observer.model,
    ).toBe('custom-observer');
    const initialized = initialMemoryConfig(true, 'custom-updater');
    expect(initialized.observer).not.toHaveProperty('model');
    expect(resolve(initialized).observer.model).toBe('custom-updater');
    expect(initialMemoryConfig(false).enabled).toBe(false);
  });

  // 【補足】dir の解決規則: 相対パスは dataDir 基準、'~/' はホームディレクトリ、絶対パスはそのまま。
  // ディレクトリが実在しなくてもエラーにしない（作成は後で記憶ストアを開くときに行う）。
  it('resolves relative and tilde paths without requiring the directory to exist', () => {
    const separateDir = join(tmpdir(), 'separate-memories');
    expect(resolve({ dir: 'saved' }).dir).toBe(join(dataDir, 'saved'));
    expect(resolve({ dir: '~/qwen-memory-config-tests' }).dir).toBe(
      join(homedir(), 'qwen-memory-config-tests'),
    );
    expect(resolve({ dir: separateDir }).dir).toBe(separateDir);
  });

  // 【補足】各サブセクションで、未知のキー（タイプミス等）は "unknown key" で拒否し、
  // オブジェクト以外（null、配列、false、文字列）も拒否することを確認する。
  // 配列も typeof では 'object' になる JavaScript の性質があるため、配列を明示的に試している。
  it.each(['retrieve', 'preload', 'updater', 'observer', 'wm', 'segment'])(
    'rejects unknown keys and malformed objects in %s',
    (group) => {
      expect(() => resolve({ [group]: { inventedOption: 1 } })).toThrow(
        /unknown key/u,
      );
      for (const value of [null, [], false, 'wrong'])
        expect(() => resolve({ [group]: value })).toThrow();
    },
  );

  // 【補足】memory セクション直下の未知キーと、memory 自体がオブジェクトでない場合も拒否する。
  it('rejects unknown root keys and non-object memory config', () => {
    expect(() => resolve({ monitor: {} })).toThrow(/unknown key/u);
    for (const raw of [null, [], false, 'true', 3])
      expect(() => resolve(raw)).toThrow();
  });

  // 【補足】defaultId（使用する記憶ライブラリの ID）はディレクトリ名に使われるため、
  // パストラバーサル（'../'）、区切り文字、隠しファイル、空白、先頭ハイフン（コマンド引数と誤認される）、
  // 長すぎる名前、空文字をすべて拒否する。%j は値を JSON 形式でテスト名に埋め込む書式。
  it.each([
    '../escape',
    'bad/path',
    '.hidden',
    'has space',
    '-starts-with-dash',
    'a'.repeat(65),
    '',
  ])('rejects unsafe selected library id %j', (defaultId) => {
    expect(() => resolve({ defaultId })).toThrow();
  });

  // 【補足】0 は「無効化」や「待たない」といった意味のある値なので、既定値に置き換えてはいけない。
  // `value || default` のように書くと 0 が既定値に化けるバグになるため、その回帰を防ぐテスト。
  it('keeps zero-valued idle and expiry controls meaningful rather than replacing them with defaults', () => {
    const config = resolve({
      observer: { intervalSec: 0, maxFrameAgeSec: 0 },
      updater: { shutdownWaitSec: 0 },
      segment: { silenceGapSec: 0 },
      preload: { urgentDays: 0, stmUpcomingGraceDays: 0 },
      retrieve: { minSim: 0, timeEdgeDays: 0, envMinGapSec: 0 },
    });
    expect(config.observer.intervalSec).toBe(0);
    expect(config.updater.shutdownWaitSec).toBe(0);
    expect(config.retrieve.envMinGapSec).toBe(0);
  });

  // 【補足】DEFAULT_MEMORY_CONFIG の全項目を走査し、型に応じて不正値を試す:
  // - 数値項目: 負数、NaN、無限大、範囲外の巨大値、数値の文字列表現、真偽値、null
  // - 真偽値項目: 'true' 文字列、1、null
  // JavaScript は '3' や true を暗黙に数値へ変換（型強制 / coercion）しがちなので、変換せず拒否することを確かめる。
  // expect の第 2 引数は失敗時に表示するメッセージ（どの項目が不正値を受け入れたか分かるように）。
  it('strictly checks every numerical and boolean parameter without coercion', () => {
    const groups = [
      'retrieve',
      'preload',
      'updater',
      'observer',
      'wm',
      'segment',
    ] as const;
    for (const group of groups) {
      for (const [key, fallback] of Object.entries(
        DEFAULT_MEMORY_CONFIG[group],
      )) {
        if (typeof fallback === 'number') {
          for (const bad of [
            -1,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            1e9,
            String(fallback),
            true,
            null,
          ]) {
            expect(
              () => resolve({ [group]: { [key]: bad } }),
              `${group}.${key} accepted ${String(bad)}`,
            ).toThrow();
          }
        } else if (typeof fallback === 'boolean') {
          for (const bad of ['true', 1, null])
            expect(() => resolve({ [group]: { [key]: bad } })).toThrow();
        }
      }
    }
    for (const bad of ['true', 1, null])
      expect(() => resolve({ enabled: bad })).toThrow();
  });

  // 【補足】件数・ミリ秒・文字数など整数でなければならない項目は、1.5 のような小数を拒否する。
  it.each([
    ['retrieve', 'topK'],
    ['retrieve', 'timeoutMs'],
    ['retrieve', 'backfillTimeoutMs'],
    ['retrieve', 'cacheSize'],
    ['retrieve', 'rrfK'],
    ['preload', 'stmMaxItems'],
    ['wm', 'maxEntries'],
    ['wm', 'maxEntryChars'],
    ['segment', 'maxTurns'],
    ['updater', 'maxTokens'],
    ['observer', 'maxContentChars'],
  ])('requires whole numbers for %s.%s', (group, key) => {
    expect(() => resolve({ [group]: { [key]: 1.5 } })).toThrow();
  });

  // 【補足】単独では正しくても、組み合わせると矛盾する設定を拒否する:
  // - 検索結果の上限 maxChars が retrievedMaxChars を超える
  // - バックフィル用タイムアウトが通常のタイムアウトより短い
  // - 区切りに必要な最小ターン数が最大ターン数を超える
  // - baseUrl 無しで apiKeyEnv だけ指定（既定のエンドポイントに別の API キーを送ってしまう恐れ）
  it.each([
    { retrieve: { maxChars: 7000, retrievedMaxChars: 6000 } },
    { retrieve: { timeoutMs: 1000, backfillTimeoutMs: 500 } },
    { segment: { maxTurns: 2, minTurnsBeforeGapCut: 3 } },
    { updater: { apiKeyEnv: 'MEMORY_TEST_KEY' } },
    { observer: { apiKeyEnv: 'MEMORY_TEST_KEY' } },
  ])('rejects inconsistent cross-field settings %j', (raw) => {
    expect(() => resolve(raw)).toThrow();
  });

  // 【補足】上の矛盾チェックの境界値（等しい値）は許容されること、
  // updater と observer がそれぞれ別のエンドポイント・API キー環境変数を持てることを確認する。
  it('accepts cross-field equality and valid per-client endpoint overrides', () => {
    const config = resolve({
      retrieve: {
        maxChars: 1000,
        retrievedMaxChars: 1000,
        timeoutMs: 500,
        backfillTimeoutMs: 500,
      },
      segment: { maxTurns: 2, minTurnsBeforeGapCut: 2 },
      updater: {
        baseUrl: 'https://updater.example/v1',
        apiKeyEnv: 'MEMORY_TEST_KEY',
      },
      observer: {
        baseUrl: 'http://127.0.0.1:9999/v1',
        apiKeyEnv: 'OBSERVER_TEST_KEY',
      },
    });
    expect(config.updater.apiKeyEnv).toBe('MEMORY_TEST_KEY');
    expect(config.observer.apiKeyEnv).toBe('OBSERVER_TEST_KEY');
  });

  // 【補足】モデル名（空、改行入り、257 文字以上、非文字列）と、API キーの環境変数名
  // （ハイフン入り、数字始まり、空白入り、改行入り）の検証を updater / observer で個別に確認する。
  // 環境変数名は英字か _ で始まり英数字と _ だけ、という一般的な規則に従う。
  it.each(['updater', 'observer'])(
    'validates the %s model and credential variable independently',
    (group) => {
      for (const model of ['', 'line\nbreak', 'x'.repeat(257), false])
        expect(() => resolve({ [group]: { model } })).toThrow();
      for (const apiKeyEnv of [
        'invalid-name',
        '1KEY',
        'key with spaces',
        'KEY\n',
      ])
        expect(() =>
          resolve({
            [group]: { baseUrl: 'https://example.test/v1', apiKeyEnv },
          }),
        ).toThrow();
    },
  );
});

// 【補足】記憶用 LLM（OpenAI 互換の chat/completions・embeddings）の HTTP エンドポイントを決める処理のテスト。
// daemon.ts は Realtime API の WebSocket URL から deriveMemoryBaseUrl() で URL を導出するので、
// ユーザーが記憶用の URL を別途設定しなくても同じリージョン・同じプロキシに向くようになっている。
describe('memory endpoint derivation', () => {
  // 【補足】変換例: wss→https、ws→http、パス /api-ws/v1/realtime → /compatible-mode/v1。
  // クエリ（?model=...）は取り除き、既に compatible-mode を含むプロキシ URL はその接頭辞を保つ。
  it.each([
    [
      'wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen',
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
    ],
    [
      'wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime',
      'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    ],
    [
      'ws://127.0.0.1:9000/api-ws/v1/realtime',
      'http://127.0.0.1:9000/compatible-mode/v1',
    ],
    [
      'https://proxy.example/prefix/compatible-mode/v1/realtime?model=qwen',
      'https://proxy.example/prefix/compatible-mode/v1',
    ],
  ])('derives a compatible HTTP endpoint from %s', (input, output) => {
    expect(deriveMemoryBaseUrl(input)).toBe(output);
  });

  // 【補足】validateMemoryBaseUrl() は http/https 以外のスキーム、認証情報入り URL（user:pass@）、
  // クエリ（秘密情報が混入しやすい）、フラグメント、相対パスを拒否する。API キーの漏えいや誤送信を防ぐため。
  it.each([
    'file:///tmp/a',
    'wss://example.test/v1',
    'https://name:secret@example.test/v1',
    'https://example.test/v1?key=secret',
    'https://example.test/v1#fragment',
    'relative/path',
  ])('rejects unsafe or ambiguous API base URL %s', (value) => {
    expect(() => validateMemoryBaseUrl(value)).toThrow();
  });

  // 【補足】導出前の WebSocket URL に認証情報が含まれていても拒否すること、
  // および末尾のスラッシュを取り除いて正規化すること（後でパスを連結するとき '//' にならないように）を確認する。
  it('rejects embedded credentials before deriving and normalizes a trailing slash', () => {
    expect(() =>
      deriveMemoryBaseUrl('wss://name:secret@example.test/realtime'),
    ).toThrow();
    expect(validateMemoryBaseUrl('https://example.test/v1/')).toBe(
      'https://example.test/v1',
    );
  });
});
