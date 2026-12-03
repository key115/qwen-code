/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import * as dingtalkPackage from './index.js';
import { plugin } from './index.js';

// 【補足】このファイルの役割: DingTalk チャネルパッケージのエントリー（index.ts）のテスト。
// 1. `plugin`（ChannelPlugin 定義）の設定項目が想定どおりか
//    （packages/cli/src/commands/channel/channel-registry.ts がこの plugin を登録して使う）
// 2. パッケージとして公開すべきシンボル（managed 版アダプター等）が index.ts から再エクスポートされているか
// を確認する。`import * as dingtalkPackage` は名前空間インポートで、公開されている全シンボルを
// 1 つのオブジェクトとして受け取る（Java のパッケージ全体を見るイメージ）。

describe('DingTalk management fields', () => {
  // 【補足】出力モード（output mode）の共通設定に対応していること、必須項目が clientId/clientSecret であること、
  // 管理 UI で扱う設定項目のキーとその順序を固定する。outputMode の項目は共通側が持つので、
  // ここで重複宣言していない（リストに含まれない）ことも同時に確認している。
  it('opts in to shared output mode without redeclaring its management field', () => {
    expect(plugin.supportsOutputMode).toBe(true);
    expect(plugin.requiredConfigFields).toEqual(['clientId', 'clientSecret']);
    expect(plugin.management?.fields.map((field) => field.key)).toEqual([
      'clientId',
      'clientSecret',
      'cardTemplateId',
      'interactiveCards',
    ]);
  });

  it('names cardTemplateId in both env-resolution lists (R2-3)', () => {
    // The settings store accepts a $VAR reference because the management field
    // is envResolvable; the runtime only resolves it if envResolvableConfigFields
    // also names it. Both must agree, or a misspelled deployment variable reaches
    // the card API as a literal template id and every reply is terminally
    // rejected. Removing either declaration reds this.
    //
    // 日本語
    // 管理フィールドが envResolvable なので、設定ストアは `$VAR` 形式の参照を受け付ける。
    // しかしランタイムが実際に解決するのは envResolvableConfigFields に名前がある場合だけ。
    // 両者が一致していないと、綴りを間違えたデプロイ変数がそのまま文字列のテンプレート ID として
    // カード API に届き、すべての返信が恒久的に拒否される。どちらかの宣言を消すとこのテストが失敗する。
    const field = plugin.management?.fields.find(
      (candidate) => candidate.key === 'cardTemplateId',
    );
    expect(field?.envResolvable).toBe(true);
    expect(plugin.envResolvableConfigFields).toContain('cardTemplateId');
  });
});

describe('DingTalk package export surface (#17173 R3)', () => {
  it('exports the managed adapter surface the CLI and deps consume', () => {
    // Reverting the managed export block must red this suite, not leave
    // every consumer test green on its direct module import.
    // 日本語
    // managed 用の export ブロックを消したら、このスイートが失敗しなければならない。
    // 利用側のテストは各モジュールを直接 import しているため、そちらだけでは緑のままになってしまう。
    // 【補足】CLI（packages/cli/src/commands/channel/managed-dingtalk.ts）はパッケージ名経由で
    // これらを import するので、ここで公開面（export surface）を固定しておく必要がある。
    expect(typeof dingtalkPackage.ManagedDingtalkAdapter).toBe('function');
    expect(typeof dingtalkPackage.dingtalkSettings).toBe('function');
    expect(typeof dingtalkPackage.createManagedDingtalkDeps).toBe('function');
    expect(typeof dingtalkPackage.DingtalkChannel).toBe('function');
    expect(typeof dingtalkPackage.webhookPlugin).toBe('object');
  });
});
