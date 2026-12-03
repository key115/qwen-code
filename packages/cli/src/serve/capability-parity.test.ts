/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: capability-parity.ts の「機能パリティ対応表」（旧来の `qwen serve`
// の各機能タグを Managed Agent〈Java 実装〉側が提供しているか）の検証テスト。
// - Managed 側のルート一覧は Java ビルドをせずに読めるよう、Java テスト
//   （ManagedSurfaceCaptureTest）が生成してコミットした「双子（twin）」ファイル
//   managed-surface.txt（1 行 = `ラベル メソッド パステンプレート 公開範囲`）から読む。
// - 対応表の各行の evidence（根拠）トークン（tool:/surface:/docs:）が実在するツール名・
//   ルートラベル・ファイルを指しているかを検証し、根拠のない「対応済み」主張を防ぐ。
// - Java 側と TypeScript 側をまたぐ整合性を CI で保つための契約テストである。
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CAPABILITY_PARITY,
  MANAGED_ONLY_NOT_A_GAP,
  MANAGED_ONLY_REPORTED,
  PARITY_COLUMNS,
  capabilityParityMatrix,
  managedOnlyLabels,
  type ManagedSurfaceSet,
} from './capability-parity.js';
import { SERVE_CAPABILITY_REGISTRY } from './capabilities.js';
import {
  HOSTED_CRON_CREATE_TOOL,
  HOSTED_MEMBER_BOARD_TOOLS,
  HOSTED_MEMBER_COMMAND_TOOL_NAMES,
  HOSTED_WORKFLOW_TOOL,
  HOSTED_WORKSPACE_FILE_TOOLS,
  HOSTED_WORKSPACE_READ_TOOLS,
  HOSTED_WORKSPACE_SHELL_TOOLS,
} from './hosted-workspace-tool-turn.js';
import {
  HOSTED_TEAM_PLAN_TOOL,
  HOSTED_TEAM_TOOLS,
} from './hosted-team-session.js';

// 【補足】import.meta.dirname は ESM で「このファイルのディレクトリ」を表す（CommonJS の __dirname 相当）。
// packages/cli/src/serve から 4 階層上がリポジトリのルート。
const REPO = resolve(import.meta.dirname, '../../../..');
const MANAGED_SURFACE_FILE = resolve(
  REPO,
  'packages/managed-agent-server/verification/src/test/resources/capability-parity/managed-surface.txt',
);
// 【補足】twin ファイルで許可される HTTP メソッドと公開範囲（surface）。これ以外は書式エラーとする。
const ROUTE_METHODS: ReadonlySet<string> = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
]);
const SURFACES: ReadonlySet<string> = new Set([
  'public',
  'webshell',
  'internal',
]);

// 【補足】ツール宣言の配列から name を持つものだけを取り出す。flatMap で「空配列を返す＝除外」する書き方。
function toolNames(
  declarations: ReadonlyArray<{ name?: string | undefined }>,
): string[] {
  return declarations.flatMap((tool) => (tool.name ? [tool.name] : []));
}

// 【補足】ホスト型ワークスペース（Managed 側）で提供される全ツール名の集合。
// evidence の `tool:名前` が実在するかの照合に使う。
const HOSTED_TOOLS = new Set([
  ...toolNames(HOSTED_WORKSPACE_FILE_TOOLS),
  ...toolNames(HOSTED_WORKSPACE_SHELL_TOOLS),
  ...toolNames(HOSTED_WORKSPACE_READ_TOOLS),
  ...toolNames(HOSTED_MEMBER_BOARD_TOOLS),
  ...HOSTED_MEMBER_COMMAND_TOOL_NAMES,
  ...toolNames(HOSTED_TEAM_TOOLS),
  HOSTED_TEAM_PLAN_TOOL.name,
  HOSTED_WORKFLOW_TOOL.name,
  HOSTED_CRON_CREATE_TOOL.name,
]);

// 【補足】空行と # で始まるコメント行は無視し、4 フィールドでない行や未知のメソッド・公開範囲は例外にする。
/** The twin `label method template surface`, read without a Java build. （双子ファイル `label method template surface` を、Java のビルドなしで読み込む） */
function readManagedSurfaceSet(
  file: string = MANAGED_SURFACE_FILE,
): ManagedSurfaceSet {
  const labels = new Set<string>();
  const routes = new Set<string>();
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line === '' || line.startsWith('#')) continue;
    const parts = line.trim().split(' ');
    if (parts.length !== 4) throw new Error(`malformed twin line: ${line}`);
    const [label, method, template, surface] = parts as [
      string,
      string,
      string,
      string,
    ];
    if (!ROUTE_METHODS.has(method)) {
      throw new Error(`unknown method in twin: ${line}`);
    }
    if (!SURFACES.has(surface)) {
      throw new Error(`unknown surface in twin: ${line}`);
    }
    labels.add(label);
    routes.add(template);
  }
  return { labels, routes };
}

/** sha256 over the sorted route lines, as `ManagedSurfaceCapture` computes it. （ソートしたルート行の sha256。Java 側の `ManagedSurfaceCapture` と同じ計算方法） */
function routeLinesDigest(lines: Iterable<string>): string {
  const hash = createHash('sha256');
  for (const line of [...lines].sort()) hash.update(`${line}\n`);
  return hash.digest('hex');
}

/**
 * Checks one evidence token against the code it names. Every kind fails
 * closed on a name that matches nothing: `docs:` must resolve to a file, and
 * `surface:` / `tool:` must be recorded, so the shape `'surface:X,docs:'` —
 * what a bad merge produces when a path drops out — cannot pass.
 *
 * 日本語
 * 1 つの根拠トークンを、それが指すコードと突き合わせて検証する。どの種類も、何にも
 * 一致しない名前では失敗する（fail closed）: `docs:` はファイルに解決されなければならず、
 * `surface:` / `tool:` は記録済みでなければならない。そのため、マージ失敗でパスが抜け落ちた
 * ときに生じる `'surface:X,docs:'` のような形は通らない。
 * 【補足】トークン形式: `tool:a+b`（ホスト型ツール名、+ 区切りで複数）、
 * `surface:LABEL`（twin のルートラベル）、`docs:path`（リポジトリ相対のファイル）。
 */
function parseEvidence(token: string, surface: ManagedSurfaceSet): void {
  const match = /^([a-z]+):(.*)$/.exec(token);
  if (match === null) throw new Error(`malformed evidence ${token}`);
  const [, kind, name] = match as unknown as [string, string, string];
  switch (kind) {
    case 'tool':
      for (const tool of name.split('+')) {
        if (!HOSTED_TOOLS.has(tool)) throw new Error(`${token}: ${tool}`);
      }
      return;
    case 'surface':
      if (!surface.labels.has(name)) throw new Error(token);
      return;
    case 'docs': {
      const path = resolve(REPO, name);
      if (!existsSync(path) || !statSync(path).isFile()) {
        throw new Error(`${token}: not a file`);
      }
      return;
    }
    default:
      throw new Error(`unknown evidence kind in ${token}`);
  }
}

// 【補足】evidence 文字列（カンマ区切り）をトークンに分割する。
function tokensOf(evidence: string): string[] {
  return evidence.split(',').map((token) => token.trim());
}

// 【補足】テスト全体で共有する、コミット済み twin ファイルの内容。
const SURFACE = readManagedSurfaceSet();

describe('capability parity matrix', () => {
  // 【補足】登録済みの全機能タグに対して、対応表の行がちょうど 1 つずつあることを確認。
  it('holds one row per legacy capability tag', () => {
    expect(Object.keys(CAPABILITY_PARITY).sort()).toEqual(
      Object.keys(SERVE_CAPABILITY_REGISTRY).sort(),
    );
  });

  // 【補足】対応表を「旧来のみ / 両方 / Managed のみ」の 3 列に集計した結果が、
  // レジストリのタグだけで構成され、旧来のみ + 両方 の合計が全タグ数と一致することを確認。
  it('reports three columns over tags the registry declares', () => {
    const matrix = capabilityParityMatrix(SURFACE);
    expect(Object.keys(matrix)).toEqual([...PARITY_COLUMNS]);
    const tags = new Set(Object.keys(SERVE_CAPABILITY_REGISTRY));
    for (const tag of [...matrix['legacy only'], ...matrix.both]) {
      expect(tags).toContain(tag);
    }
    expect(matrix['legacy only'].length + matrix.both.length).toBe(tags.size);
  });

  // 【補足】Managed が提供していない（legacy / absent の）行は、理由が空でないことを確認。
  it.each(
    Object.entries(CAPABILITY_PARITY).filter(
      ([, row]) => row.standing !== 'managed',
    ),
  )('%s says why the Managed path does not stand behind it', (_tag, row) => {
    expect(row.evidence.trim().length).toBeGreaterThan(0);
  });

  // 【補足】Managed が提供している（managed の）行は、根拠トークンがすべて実在を指すことを確認。
  it.each(
    Object.entries(CAPABILITY_PARITY).filter(
      ([, row]) => row.standing === 'managed',
    ),
  )('%s points at Managed evidence that exists', (_tag, row) => {
    for (const token of tokensOf(row.evidence)) parseEvidence(token, SURFACE);
  });

  // 【補足】文書化された Managed 側の機能（web_shell_brand）が「旧来のみ」列に入らないことの回帰テスト。
  it('keeps a documented Managed surface out of the legacy-only column', () => {
    expect(CAPABILITY_PARITY.web_shell_brand.standing).toBe('managed');
    expect(capabilityParityMatrix(SURFACE)['legacy only']).not.toContain(
      'web_shell_brand',
    );
  });

  // 【補足】BTW/recap の統合受け入れが未完了であるという注意書きが、英語版・中国語版の設計文書の
  // 両方に残っていることを確認（対応表で「managed」としても過大評価しないための歯止め）。
  it('preserves the BTW/recap integrated-acceptance caveat in the linked bilingual design', () => {
    expect(
      readFileSync(
        resolve(REPO, 'docs/design/2026-11-19-managed-web-ui-parity.md'),
        'utf8',
      ),
    ).toContain(
      'Integrated acceptance of BTW and recap remains pending; preserve the [existing BTW and recap design](2026-11-09-managed-btw-recap.md)',
    );
    expect(
      readFileSync(
        resolve(REPO, 'docs/design/2026-11-19-managed-web-ui-parity.zh-CN.md'),
        'utf8',
      ),
    ).toContain(
      'BTW 与 recap 的完整集成验收仍待完成；保留[既有 BTW 与 recap 设计](2026-11-09-managed-btw-recap.zh-CN.md)',
    );
  });

  // 【補足】issue #17717 で訂正された行が、そのとおりの standing と理由を保っていることを固定する。
  // as const はリテラル型として推論させ、tag をレジストリのキー型として扱えるようにするため。
  it.each([
    [
      'session_btw',
      { standing: 'managed', evidence: 'surface:SIDE_QUERY_CREATE' },
    ],
    [
      'session_btw_stream',
      { standing: 'managed', evidence: 'surface:SIDE_QUERY_STREAM' },
    ],
    [
      'session_recap',
      { standing: 'managed', evidence: 'surface:SIDE_QUERY_CREATE' },
    ],
    [
      'workspace_archived_session_export',
      { standing: 'managed', evidence: 'surface:ITEM_LIST' },
    ],
    [
      'session_worktree_persistence_v1',
      {
        standing: 'absent',
        evidence:
          'Managed persists Session-owned worktrees, but its descriptor has no per-response persisted-v1 attestation',
      },
    ],
    [
      'session_worktree_reset_v1',
      {
        standing: 'absent',
        evidence:
          'Managed worktree inspect and cleanup do not transfer checkout ownership to a fresh replacement Session',
      },
    ],
    [
      'session_worktree_branch_v1',
      {
        standing: 'absent',
        evidence:
          'Managed allocates an initial branch during worktree creation, but has no post-create create-branch-here operation',
      },
    ],
    [
      'session_worktree_handoff_v1',
      {
        standing: 'absent',
        evidence:
          'Managed has no operation that moves a Session and its work between its worktree and the local checkout',
      },
    ],
    [
      'workspace_git_worktrees',
      {
        standing: 'absent',
        evidence:
          'Managed lists, inspects and cleans up its own Session worktrees, not the repository-wide Git worktree set',
      },
    ],
  ] as const)(
    '%s records its #17717 correction without overstating parity',
    (tag, row) => {
      expect(CAPABILITY_PARITY[tag]).toEqual(row);
    },
  );

  // 【補足】「Managed のみ」列は、どの行からも surface: で引用されていないルートラベルから
  // MANAGED_ONLY_NOT_A_GAP（差分扱いしないもの）を除いて導出され、それが
  // MANAGED_ONLY_REPORTED（既知のリスト）と一致することを確認。
  it('derives the managed-only column from uncited route labels', () => {
    const cited = new Set(
      Object.values(CAPABILITY_PARITY).flatMap((row) =>
        tokensOf(row.evidence)
          // 【補足】`?.[1]` はマッチしなければ undefined を返し、filter の型ガード `label is string` で
          // string[] に絞り込む（TypeScript の型述語。Java には無い仕組み）。
          .map((token) => /^surface:(.+)$/.exec(token)?.[1])
          .filter((label): label is string => label !== undefined),
      ),
    );
    const uncited = [...SURFACE.labels]
      .filter(
        (label) => !cited.has(label) && !MANAGED_ONLY_NOT_A_GAP.has(label),
      )
      .sort();
    expect(managedOnlyLabels(SURFACE)).toEqual(uncited);
    expect(uncited).toEqual([...MANAGED_ONLY_REPORTED].sort());
  });

  // 【補足】旧来のタグを持たない新しい Managed ルートが追加されたら「Managed のみ」列に出ることを確認。
  it('reports a Managed route with no legacy tag', () => {
    const extra = {
      labels: new Set([...SURFACE.labels, 'SOME_FUTURE_ROUTE']),
      routes: SURFACE.routes,
    };
    expect(capabilityParityMatrix(extra)['managed only']).toContain(
      'SOME_FUTURE_ROUTE',
    );
  });

  // 【補足】除外リスト（MANAGED_ONLY_NOT_A_GAP）に、twin に存在しないラベルが紛れていないことを確認。
  it('excludes only labels the twin actually records', () => {
    expect(
      [...MANAGED_ONLY_NOT_A_GAP].filter((label) => !SURFACE.labels.has(label)),
    ).toEqual([]);
  });
});

// 【補足】parseEvidence 自体のバリデーションの検証。
describe('evidence tokens', () => {
  // 【補足】名前が空のトークン（'docs:' など）や未知の種類 'route:' はすべて拒否されることを確認。
  it('rejects evidence that names nothing', () => {
    const accepted = ['docs:', 'surface:', 'tool:', 'route:'].filter(
      (token) => {
        try {
          parseEvidence(token, SURFACE);
          return true;
        } catch {
          return false;
        }
      },
    );
    expect(accepted).toEqual([]);
  });

  // 【補足】docs: がディレクトリを指す場合も拒否される。
  it('rejects a docs target that is a directory', () => {
    expect(() => parseEvidence('docs:docs/design', SURFACE)).toThrow();
  });

  // 【補足】旧形式の route: 根拠を使っている行がもう残っていないことを確認。
  it('rejects a route prefix, now that no row cites one', () => {
    const tokens = Object.values(CAPABILITY_PARITY).flatMap((row) =>
      tokensOf(row.evidence),
    );
    expect(tokens.filter((token) => token.startsWith('route:'))).toEqual([]);
  });

  // 【補足】twin に記録されていないラベルを surface: で主張すると失敗し、記録済みなら通ることを確認。
  it('fails a surface claim the twin does not record', () => {
    const withoutRead: ManagedSurfaceSet = {
      labels: new Set(
        [...SURFACE.labels].filter((label) => label !== 'WORKSPACE_FILES_READ'),
      ),
      routes: SURFACE.routes,
    };
    expect(() =>
      parseEvidence('surface:WORKSPACE_FILES_READ', withoutRead),
    ).toThrow();
    expect(() =>
      parseEvidence('surface:WORKSPACE_FILES_READ', SURFACE),
    ).not.toThrow();
  });
});

// 【補足】コミットされた twin ファイル自体の健全性（存在・書式・重複なし・ダイジェスト一致）の検証。
describe('committed Managed surface twin', () => {
  it('resolves to the fixture inside this repository', () => {
    expect(existsSync(MANAGED_SURFACE_FILE)).toBe(true);
  });

  it('records one four-field route per line', () => {
    const lines = readFileSync(MANAGED_SURFACE_FILE, 'utf8')
      .split('\n')
      .filter((line) => line !== '' && !line.startsWith('#'));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line.split(' ')).toHaveLength(4);
  });

  it('records each route once', () => {
    const keys = readFileSync(MANAGED_SURFACE_FILE, 'utf8')
      .split('\n')
      .filter((line) => line !== '' && !line.startsWith('#'))
      .map((line) => {
        const [label, method, template] = line.trim().split(' ') as [
          string,
          string,
          string,
        ];
        expect(label).toMatch(/^[A-Z][A-Z0-9_]*$/);
        return `${method} ${template}`;
      });
    expect(new Set(keys).size).toBe(keys.length);
  });

  // 【補足】ファイル先頭の `# sha256 of the route lines below: <hex>` ヘッダーが、実際のルート行から
  // 計算したダイジェストと一致することを確認。手編集で行だけ変えて Java 側との同期が崩れるのを防ぐ。
  it('pins the digest of its own route lines', () => {
    const lines = readFileSync(MANAGED_SURFACE_FILE, 'utf8').split('\n');
    const header = lines
      .map((line) =>
        /^# sha256 of the route lines below: ([0-9a-f]{64})$/.exec(line),
      )
      .find((match) => match !== null);
    expect(header).not.toBeNull();
    const committed = lines
      .filter((line) => line !== '' && !line.startsWith('#'))
      .map((line) => {
        const [, method, template] = line.trim().split(' ') as [
          string,
          string,
          string,
        ];
        return `${method} ${template}`;
      });
    expect(header![1]).toBe(routeLinesDigest(committed));
  });
});
