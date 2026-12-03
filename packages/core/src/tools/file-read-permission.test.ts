/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { runWithTurnSkillSnapshot } from '../skills/turn-skill-snapshot.js';
import {
  clearAutoMemoryRootCache,
  getAutoMemoryRoot,
} from '../memory/paths.js';
import { WorkspaceContext } from '../utils/workspaceContext.js';
import { getFileReadDefaultPermission } from './file-read-permission.js';

// 【補足】このファイルの役割: getFileReadDefaultPermission()（file-read-permission.ts）の単体テスト。
// この関数は read_file などの読み取り系ツールが、確認なしで読んでよい（'allow'）か、ユーザーに確認する
// （'ask'）かを決める。ワークスペース内と、許可リストのルート（プロジェクト一時ディレクトリ、スキル、
// 拡張機能、計画、ワークフロー、自動メモリ等）配下は 'allow'、それ以外は 'ask'。
// 最重要の検証は「許可リストのルート内に置かれたシンボリックリンク経由で、外部の秘密ファイル
// （secretFile）を確認なしに読めてはいけない」こと。各テストは一時ディレクトリに実ファイル・
// 実シンボリックリンクを作って判定する（Windows ではシンボリックリンクのテストをスキップ）。

const skipOnWindows = process.platform === 'win32';

/**
 * Layout built once for the whole suite. The temp base is realpath'd up front
 * so assertions do not depend on macOS resolving `/var` to `/private/var`
 * partway through a comparison.
 *
 * 日本語
 * スイート全体で一度だけ作るディレクトリ構成。一時ディレクトリの基点は最初に realpath で実パスに解決しておく。
 * macOS では `/var` が途中で `/private/var` に解決されることがあり、比較結果がそれに左右されないようにするため。
 */
interface Layout {
  base: string;
  workspace: string;
  projectTempDir: string;
  projectDir: string;
  globalTempDir: string;
  userSkillsDir: string;
  userExtensionsDir: string;
  plansDir: string;
  userWorkflowsDir: string;
  workflowRunsDir: string;
  memoryBaseDir: string;
  /** Outside the workspace and outside every allow-listed root. （ワークスペース外かつ、どの許可リストのルートにも属さない場所。秘密ファイルの置き場） */
  secretsDir: string;
  secretFile: string;
}

let layout: Layout;
let originalMemoryBaseDir: string | undefined;

// 【補足】判定関数が参照する Config のメソッドだけを持つモック。各許可ルートのパスを layout から返す。
function makeConfig(overrides: { plansDir?: string } = {}): Config {
  const workspaceContext = new WorkspaceContext(layout.workspace);
  return {
    getWorkspaceContext: () => workspaceContext,
    getTargetDir: () => layout.workspace,
    getPlansDir: () => overrides.plansDir ?? layout.plansDir,
    storage: {
      getProjectTempDir: () => layout.projectTempDir,
      getProjectDir: () => layout.projectDir,
      getWorkflowRunsDir: () => layout.workflowRunsDir,
      getUserSkillsDirs: () => [layout.userSkillsDir],
    },
  } as unknown as Config;
}

function permissionFor(requestedPath: string) {
  return getFileReadDefaultPermission(makeConfig(), requestedPath);
}

// 【補足】ターンごとのスキルスナップショット（runWithTurnSkillSnapshot）の検証。スキルの SKILL.md は
// ターン開始時に別の場所（turn-skills/）へ複製（staged）されることがある。複製先は通常 'ask' だが、
// そのターンの中では元ファイル（sourceFilePath）と同じ判定（ここではワークスペース内なので 'allow'）になる。
// ターンの外に出れば再び 'ask' に戻り、関係ない秘密ファイルは中でも 'ask' のまま。
it('uses the original Skill file policy only inside the captured turn', () => {
  const original = path.join(layout.workspace, 'fixture', 'SKILL.md');
  const staged = path.join(layout.base, 'turn-skills', 'SKILL.md');
  fs.mkdirSync(path.dirname(staged), { recursive: true });
  fs.writeFileSync(staged, 'Fixture');
  expect(permissionFor(staged)).toBe('ask');

  runWithTurnSkillSnapshot(
    {
      version: 1,
      id: 'test',
      digest: 'test',
      skills: [
        {
          name: 'fixture',
          description: 'Fixture',
          body: 'Fixture',
          level: 'project',
          filePath: staged,
          sourceFilePath: original,
        },
      ],
    },
    () => {
      expect(permissionFor(staged)).toBe(permissionFor(original));
      expect(permissionFor(staged)).toBe('allow');
      expect(permissionFor(layout.secretFile)).toBe('ask');
    },
  );

  expect(permissionFor(staged)).toBe('ask');
});

// 【補足】スイート開始時に一度だけ、ワークスペース・各許可ルート・秘密ディレクトリを作り、
// 秘密ファイル（中身 'SENTINEL-SECRET'）を置く。
beforeAll(() => {
  const base = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-file-read-perm-')),
  );
  layout = {
    base,
    workspace: path.join(base, 'workspace'),
    projectTempDir: path.join(base, 'runtime', 'projects', 'p1', 'tmp'),
    projectDir: path.join(base, 'runtime', 'projects', 'p1'),
    globalTempDir: path.join(base, 'runtime', 'tmp'),
    userSkillsDir: path.join(base, 'runtime', 'skills'),
    userExtensionsDir: path.join(base, 'runtime', 'extensions'),
    plansDir: path.join(base, 'runtime', 'plans'),
    userWorkflowsDir: path.join(base, 'home', '.qwen', 'workflows'),
    workflowRunsDir: path.join(base, 'runtime', 'workflow-runs-sentinel'),
    memoryBaseDir: path.join(base, 'runtime', 'memory-base'),
    secretsDir: path.join(base, 'secrets'),
    secretFile: path.join(base, 'secrets', 'credentials'),
  };

  for (const dir of [
    layout.workspace,
    layout.projectTempDir,
    path.join(layout.projectDir, 'subagents'),
    layout.globalTempDir,
    layout.userSkillsDir,
    layout.userExtensionsDir,
    layout.plansDir,
    layout.userWorkflowsDir,
    layout.workflowRunsDir,
    layout.memoryBaseDir,
    layout.secretsDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(layout.secretFile, 'SENTINEL-SECRET', 'utf8');

  // Keep the auto-memory branch hermetic: point it at an empty temp base so no
  // candidate below can accidentally land inside a real ~/.qwen/memories.
  //
  // 日本語
  // 自動メモリの判定を外部環境から切り離す（hermetic にする）: 空の一時ディレクトリを指すようにし、
  // 以下のテスト対象パスが誤って本物の ~/.qwen/memories 内に該当しないようにする。
  originalMemoryBaseDir = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
  process.env['QWEN_CODE_MEMORY_BASE_DIR'] = layout.memoryBaseDir;
  clearAutoMemoryRootCache();
});

// 【補足】環境変数を元に戻し、メモリルートのキャッシュを消して一時ディレクトリを削除する。
afterAll(() => {
  if (originalMemoryBaseDir === undefined) {
    delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
  } else {
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = originalMemoryBaseDir;
  }
  clearAutoMemoryRootCache();
  fs.rmSync(layout.base, { recursive: true, force: true });
});

// 【補足】Storage の静的メソッド（ホームディレクトリ配下の実パスを返す）を一時ディレクトリに差し替える。
beforeEach(() => {
  vi.spyOn(Storage, 'getGlobalTempDir').mockReturnValue(layout.globalTempDir);
  vi.spyOn(Storage, 'getUserExtensionsDir').mockReturnValue(
    layout.userExtensionsDir,
  );
  vi.spyOn(Storage, 'getUserWorkflowsDir').mockReturnValue(
    layout.userWorkflowsDir,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('getFileReadDefaultPermission', () => {
  // 【補足】基本の包含判定: 許可された場所の中なら allow、外なら ask。
  describe('baseline containment', () => {
    it('allows a real file inside the workspace', () => {
      const file = path.join(layout.workspace, 'src.ts');
      fs.writeFileSync(file, 'x', 'utf8');
      expect(permissionFor(file)).toBe('allow');
    });

    it('allows a real file inside an allow-listed root', () => {
      const file = path.join(layout.projectTempDir, 'scratch.txt');
      fs.writeFileSync(file, 'x', 'utf8');
      expect(permissionFor(file)).toBe('allow');
    });

    // 【補足】worktree に移動した後でも、プロジェクトメモリは起動時に紐付いた所有者（owner: 起動時の cwd と
    // メモリ基点）で解決したパスなら allow、現在のワークスペースから素朴に解決した別のパスは ask。
    // vi.stubEnv で環境変数 QWEN_CODE_MEMORY_LOCAL を未設定にしている（afterEach で unstubAllEnvs により復元）。
    it('allows project memory through the bound owner after a worktree move', () => {
      vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', undefined);
      const config = makeConfig();
      const owner = {
        cwd: path.join(layout.base, 'launch'),
        memoryBaseDir: path.join(layout.base, 'launch-memory'),
      };
      config.getProjectMemoryOwner = () => owner;
      const owned = path.join(
        getAutoMemoryRoot(layout.workspace, owner),
        'topic.md',
      );
      const unrelated = path.join(
        getAutoMemoryRoot(layout.workspace),
        'topic.md',
      );

      expect(getFileReadDefaultPermission(config, owned)).toBe('allow');
      expect(getFileReadDefaultPermission(config, unrelated)).toBe('ask');
    });

    it('allows a not-yet-created file under a real allow-listed root', () => {
      // The nearest-existing walk must not downgrade a legitimate root just
      // because the leaf is absent — write/edit pre-reads hit this constantly.
      //
      // 日本語
      // 「存在する最も近い祖先までさかのぼる」処理は、末端のファイルが無いという理由だけで正当なルートを
      // ask に格下げしてはいけない。write/edit の事前読み込みはこのケースに頻繁に当たる。
      expect(
        permissionFor(path.join(layout.projectTempDir, 'absent.txt')),
      ).toBe('allow');
    });

    // Every workflow result and completion notification names a path under
    // the run dir — the resume journal above all — so reading one back must
    // not stall on a confirmation prompt the model cannot answer.
    //
    // 日本語
    // ワークフローの結果や完了通知はすべて実行ディレクトリ配下のパス（特に再開用のジャーナル）を示す。
    // それを読み返すときに、モデルには答えられない確認プロンプトで止まってはいけない。
    it('allows a workflow run journal', () => {
      const journal = path.join(
        layout.workflowRunsDir,
        'wf_1234abcd',
        'journal.jsonl',
      );
      fs.mkdirSync(path.dirname(journal), { recursive: true });
      fs.writeFileSync(journal, '{}\n', 'utf8');
      expect(permissionFor(journal)).toBe('allow');
    });

    it('allows a persisted inline workflow script', () => {
      const script = path.join(
        layout.workflowRunsDir,
        'generated',
        'inline',
        'wf_1234abcd.js',
      );
      fs.mkdirSync(path.dirname(script), { recursive: true });
      fs.writeFileSync(script, 'return 1;', 'utf8');
      expect(permissionFor(script)).toBe('allow');
    });

    it('allows a user-scope saved workflow script', () => {
      const script = path.join(layout.userWorkflowsDir, 'triage.js');
      fs.writeFileSync(script, 'return 1;', 'utf8');
      expect(permissionFor(script)).toBe('allow');
    });

    it('asks for a plain file outside every root', () => {
      expect(permissionFor(layout.secretFile)).toBe('ask');
    });

    it('asks for a missing file outside every root', () => {
      expect(permissionFor(path.join(layout.secretsDir, 'absent'))).toBe('ask');
    });
  });

  // The regression this suite exists for. A lexical `path.resolve` classifies
  // a symlink by where it SITS, and every root below is agent-writable — so
  // the old check handed out a silent `allow` for any file on the host, with
  // no confirmation prompt at all.
  //
  // 日本語
  // このスイートが存在する理由となった回帰。文字列上の `path.resolve` は、シンボリックリンクを「置かれている場所」で
  // 判定してしまう。そして以下のルートはすべてエージェントが書き込める場所である。そのため以前の判定は、
  // エージェントがルート内にリンクを作るだけで、ホスト上の任意のファイルを確認プロンプト一切なしに 'allow' していた。
  // 【補足】正しくはリンク先を realpath で解決した実体の場所で判定する。describe.skipIf は条件が真ならスキップする。
  describe.skipIf(skipOnWindows)(
    'symlinks planted inside an allow-listed root',
    () => {
      const roots: Array<[string, () => string]> = [
        ['project-temp-dir', () => layout.projectTempDir],
        ['subagents-dir', () => path.join(layout.projectDir, 'subagents')],
        ['global-temp-dir', () => layout.globalTempDir],
        ['user-skills-dir', () => layout.userSkillsDir],
        ['user-extensions-dir', () => layout.userExtensionsDir],
        ['plans-dir', () => layout.plansDir],
        ['user-workflows-dir', () => layout.userWorkflowsDir],
        ['workflow-runs-dir', () => layout.workflowRunsDir],
      ];

      // 【補足】各ルート内に秘密ファイルへのファイルシンボリックリンクを作り、それが ask になることを確認する。
      it.each(roots)('asks for a file symlink under the %s', (name, root) => {
        const link = path.join(root(), `escape-${name}`);
        fs.symlinkSync(layout.secretFile, link);
        expect(permissionFor(link)).toBe('ask');
      });

      it('asks when a directory symlink is traversed', () => {
        const link = path.join(layout.globalTempDir, 'dirlink');
        fs.symlinkSync(layout.secretsDir, link, 'dir');
        expect(permissionFor(path.join(link, 'credentials'))).toBe('ask');
      });

      it('asks for a dangling symlink whose target is outside', () => {
        // fs.existsSync() follows links and reports a dangling one as missing,
        // so a naive nearest-existing walk would stop at the root and allow it.
        //
        // 日本語
        // fs.existsSync() はリンクをたどるので、リンク先が存在しない（dangling）リンクを「存在しない」と報告する。
        // そのため素朴に「存在する最も近い祖先」をさかのぼると、ルートで止まって allow してしまう。
        // 後でリンク先にファイルが作られると、外部ファイルを読めてしまうため ask にする必要がある。
        const link = path.join(layout.plansDir, 'dangling');
        fs.symlinkSync(path.join(layout.secretsDir, 'not-yet-created'), link);
        expect(permissionFor(link)).toBe('ask');
      });

      // 【補足】外部を指すディレクトリリンクの先にある、まだ存在しないファイルも ask になる。
      it('asks for a not-yet-created file behind an escaping dir symlink', () => {
        const realNested = path.join(layout.base, 'real-nested');
        fs.mkdirSync(realNested, { recursive: true });
        const link = path.join(layout.globalTempDir, 'nested');
        fs.symlinkSync(realNested, link, 'dir');
        expect(permissionFor(path.join(link, 'new.txt'))).toBe('ask');
      });
    },
  );

  // 【補足】逆に、許可ルート自体がシンボリックリンクとして設定されている場合は、ルート側も要求パス側も
  // 実パスに正規化（canonicalize）して比較するので、正当なアクセスは allow のままであることを確認する。
  describe.skipIf(skipOnWindows)(
    'symlinked roots still match, because both sides are canonicalized',
    () => {
      it('allows a file reached through a symlinked allow-listed root', () => {
        const realRoot = path.join(layout.base, 'real-plans');
        fs.mkdirSync(realRoot, { recursive: true });
        const file = path.join(realRoot, 'plan.md');
        fs.writeFileSync(file, 'x', 'utf8');

        const linkedPlans = path.join(layout.base, 'linked-plans');
        fs.symlinkSync(realRoot, linkedPlans, 'dir');
        const config = makeConfig({ plansDir: linkedPlans });

        // Requested by real path while the configured root is the symlink.
        // 設定上のルートがリンクで、要求は実パスで来た場合。
        expect(getFileReadDefaultPermission(config, file)).toBe('allow');
        // ...and by the symlink while the file resolves to the real path.
        // …そして要求がリンク経由で来て、ファイルは実パスに解決される場合。
        expect(
          getFileReadDefaultPermission(
            config,
            path.join(linkedPlans, 'plan.md'),
          ),
        ).toBe('allow');
      });
    },
  );
});
