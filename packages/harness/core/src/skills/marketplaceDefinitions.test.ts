/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SkillManager } from './skillManager.js';
import type { LoadedPlugin } from '../plugins/types.js';
import { WorkflowRegistry } from '../workflows/workflow-registry.js';
import { workflowToSkill } from '../workflows/workflow-skills.js';
import type { Config } from '../config/config.js';

// 【補足】このファイルの役割: スキル定義（SkillDefinition）の plugin フィールドに入る
// 「マーケットプレイス帰属情報」（どのマーケット・組織・商品・バージョンのプラグイン由来か）を検証するテスト。
// 帰属情報はプラグインディレクトリの `.qoder/marketplace.json` から
// plugins/pluginMarketplaceMetadata.ts の readPluginMarketplaceMetadata() で読まれ、
// SkillManager.discoverSkills()（スキル/フォークコマンド）や workflows/workflow-skills.ts の
// workflowToSkill()（ワークフロー）でスキル定義にコピーされる。テレメトリやフック通知で使われる。
// プラグイン以外（組み込み・動的プロジェクトスキル）は空文字で埋めた値（empty）になる仕様。

// 【補足】テスト中に作った一時ディレクトリを記録し、afterEach でまとめて削除する。
// splice(0) は配列を空にしつつ中身を取り出す（次のテストに残さないため）。
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(
      root,
      { recursive: true, force: true }
    )),
  );
});
// 【補足】正しい帰属情報のサンプル（marketplace.json に書き込む内容 = 期待値）。
const market = {
  marketSourceId: 'sash-enterprise',
  orgId: 'org_2291',
  itemKind: 'plugin',
  marketItemId: 'plg_3c0d1e',
  displayName: '研发效能工具集',
  version: '0.3.1',
};
// 【補足】帰属情報が無い場合の正規化後の値。undefined ではなく全項目空文字のオブジェクトになる。
const empty = {
  marketSourceId: '',
  orgId: '',
  itemKind: '',
  marketItemId: '',
  displayName: '',
  version: '',
};

describe(
  'marketplace definitions',
  () => {
    // 【補足】組み込みスキル（'simplify'）と動的プロジェクトスキルは、たとえ定義に plugin 情報が
    // 付いていても（market を渡しても）空の帰属情報に正規化されることを検証する。
    // プラグイン以外のスキルが勝手にマーケット商品を名乗れないようにするため。
    it(
      'initializes empty marketplace fields for bundled and dynamic project definitions',
      async () => {
        const manager = new SkillManager();
        await manager.discoverSkills({ emitToFeed: false });
        expect(manager.getSkill('simplify')?.plugin).toEqual(empty);
        manager.addDynamicSkills(
          '/dynamic',
          [
            {
              name: 'local',
              description: '',
              body: '',
              location: '/dynamic/SKILL.md',
              skillRoot: '/dynamic',
              plugin: { ...market },
            },
          ]
        );
        expect(manager.getSkill('local')?.plugin).toEqual(empty);
      }
    );

    // 【補足】手順:
    //   1. 一時ディレクトリにプラグイン構成（.qoder/marketplace.json、skills/review/SKILL.md、
    //      commands/audit.md［context: fork = 別エージェントで実行するコマンド］）を作る。
    //   2. discoverSkills で読み込むと、'demo:review' スキルと 'demo:audit' フォークコマンドの両方に
    //      market の帰属情報が付く（manifest の version='wrong' ではなく marketplace.json の値が使われる）。
    //   3. marketplace.json を削除して再読み込みすると、新しい定義は空の帰属情報になる。
    //   4. 以前取得したスキル定義オブジェクト（skill）の値は変わらない（スナップショットとして独立している）。
    it(
      'loads plugin skills and fork commands with marketplace snapshots, refreshing after reload',
      async () => {
        const root = await mkdtemp(join(
          tmpdir(),
          'market-skills-'
        ));
        roots.push(root);
        await mkdir(join(
          root,
          '.qoder'
        ));
        await mkdir(
          join(
            root,
            'skills',
            'review'
          ),
          { recursive: true }
        );
        await mkdir(join(
          root,
          'commands'
        ));
        await writeFile(
          join(
            root,
            '.qoder',
            'marketplace.json'
          ),
          JSON.stringify({ ...market, schemaVersion: 1 }),
        );
        await writeFile(
          join(
            root,
            'skills',
            'review',
            'SKILL.md'
          ),
          '---\nname: review\ndescription: review\n---\nReview',
        );
        await writeFile(
          join(
            root,
            'commands',
            'audit.md'
          ),
          '---\ndescription: audit\ncontext: fork\n---\nAudit',
        );
        // 【補足】LoadedPlugin（インストール済みプラグイン）の偽オブジェクト。必要な項目だけ埋めて `as` で型を合わせる。
        const plugin = {
          name: 'demo',
          path: root,
          source: 'local',
          repository: 'local',
          manifest: { name: 'demo', version: 'wrong' },
          enabled: true,
          skillsPath: join(
            root,
            'skills'
          ),
          commandsPath: join(
            root,
            'commands'
          ),
        } as LoadedPlugin;
        const manager = new SkillManager();
        manager.setDisableBuiltinSkills(true);
        await manager.discoverSkills({ plugins: [plugin], emitToFeed: false });
        const skill = manager.getSkill('demo:review');
        expect(skill?.plugin).toEqual(market);
        expect(manager.getSkill('demo:audit')?.plugin).toEqual(market);
        await rm(join(
          root,
          '.qoder',
          'marketplace.json'
        ));
        await manager.discoverSkills({ plugins: [plugin], emitToFeed: false });
        expect(manager.getSkill('demo:review')?.plugin).toEqual(empty);
        expect(skill?.plugin).toEqual(market);
      }
    );

    // 【補足】プラグインが提供するワークフロー（workflow）でも、WorkflowRegistry が読んだ帰属情報が
    // workflowToSkill() で作るスキル定義にコピーされることを検証する。
    // 最後に definition 側を書き換えても entry 側が変わらないことで、参照共有ではなく
    // 値のコピー（防御的コピー）になっていることを確認している。
    it(
      'copies workflow marketplace metadata into the skill definition',
      async () => {
        const root = await mkdtemp(join(
          tmpdir(),
          'market-workflow-'
        ));
        roots.push(root);
        await mkdir(join(
          root,
          '.qoder'
        ));
        await writeFile(
          join(
            root,
            '.qoder',
            'marketplace.json'
          ),
          JSON.stringify(market),
        );
        const registry = new WorkflowRegistry({
          projectRoot: root,
          homeDir: root,
          pluginWorkflows: [
            {
              pluginName: 'demo',
              pluginPath: root,
              workflows: [
                {
                  script:
                    'export const meta = { name: "audit", description: "Audit" };',
                },
              ],
            },
          ],
        });
        const entry = (await registry.listAvailable()).entries.find(
          (e) => e.name === 'demo:audit',
        )!;
        expect(entry.plugin).toEqual(market);
        const definition = workflowToSkill(
          entry,
          {
            getSessionArtifactProjectRoot: () => root,
          } as Config
        );
        expect(definition.plugin).toEqual(market);
        definition.plugin!.version = 'mutated';
        expect(entry.plugin).toEqual(market);
      }
    );
  }
);
