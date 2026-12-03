import { describe, expect, it } from 'vitest';
import type { DaemonSessionArtifactInput } from '@qwen-code/sdk/daemon';
import { readReportedArtifacts } from './reported-artifacts';

// 【補足】このファイルの役割: reported-artifacts.ts の readReportedArtifacts() のテスト。
// スラッシュコマンド（例: /export）の結果メッセージの _meta.sessionArtifacts から成果物（artifact）を
// 取り出す処理が、「正しい記述子だけを採用し、不正な値や余計なフィールドは捨てる」ことを確認する。
// _meta はトランスクリプト経由で届く信用できない入力なので、ここが daemon の成果物ストアへの
// 唯一の防壁になる。そのためセキュリティ上の境界テストとして重要。

// 【補足】/export コマンドが実際に出力するのと同じ形の「正しい」成果物記述子。
// 各テストはこれを土台に 1 箇所だけ壊した値を作り、どの検査で弾かれるかを確かめる。
const exportedArtifact: DaemonSessionArtifactInput = {
  kind: 'file',
  storage: 'workspace',
  title: 'qwen-code-export-2026-01-01T00-00-00-000Z.md',
  workspacePath: 'qwen-code-export-2026-01-01T00-00-00-000Z.md',
  mimeType: 'text/markdown; charset=utf-8',
  sizeBytes: 42,
};

// 【補足】スラッシュコマンド由来の _meta を作るヘルパー。source: 'slash_command' でないと
// readReportedArtifacts() は何も返さないので、全テストでこの形に包んで渡す。
function slashCommandMeta(sessionArtifacts: unknown) {
  return { source: 'slash_command', sessionArtifacts };
}

describe('readReportedArtifacts', () => {
  // Each rejecting fixture carries exactly one defect and is otherwise a
  // valid export descriptor, so it isolates a single guard clause. The
  // accepted vocabulary comes from the producer: `exportCommand` emits
  // kind 'file' | 'html' with storage 'workspace'.
  //
  // 日本語
  // 弾かれる側の各テストデータは欠陥をちょうど 1 つだけ持ち、それ以外は正しい export 記述子なので、
  // ガード条件を 1 つずつ切り分けて検証できる。受け付ける値の範囲は生成側に合わせている:
  // `exportCommand` は kind 'file' | 'html'、storage 'workspace' を出力する。
  // 【補足】it.each は同じテスト本体を配列の各要素で繰り返し実行する（JUnit の @ParameterizedTest 相当）。
  // 1 つ目の expect は「不正な記述子だけなら空配列」、2 つ目は「正しいものと混在しても不正分だけ除外され、
  // 正しいものは残る」こと（1 件の不正で全体が捨てられないこと）を確認している。
  it.each([
    { ...exportedArtifact, storage: 'published' },
    { ...exportedArtifact, kind: 'image' },
    { ...exportedArtifact, managedId: 'existing' },
  ])('drops a descriptor whose only defect is %s', (descriptor) => {
    expect(readReportedArtifacts(slashCommandMeta([descriptor]))).toEqual([]);
    expect(
      readReportedArtifacts(slashCommandMeta([exportedArtifact, descriptor])),
    ).toEqual([exportedArtifact]);
  });

  it('rebuilds the descriptor instead of forwarding transcript metadata', () => {
    // The projection is the only barrier between transcript-carried `_meta`
    // and the fields the daemon store honors, so fields the producer never
    // emits must not ride along.
    // 日本語
    // この変換（projection）は、トランスクリプトが運ぶ `_meta` と daemon ストアが信用するフィールドとの間の
    // 唯一の防壁である。生成側が決して出力しないフィールドが紛れ込んで通ってはならない。
    // 【補足】例えば metadata の sha256 を偽装されると、ファイル整合性の検証をすり抜けられる恐れがある。
    // そのため入力をそのまま転送せず、許可したフィールドだけで記述子を作り直すことを確認する。
    const descriptor = {
      ...exportedArtifact,
      description: 'model-authored summary',
      metadata: { 'qwen.workspace.sha256': 'forged' },
      retention: 'pinned',
      clientRetained: true,
    };
    expect(readReportedArtifacts(slashCommandMeta([descriptor]))).toEqual([
      exportedArtifact,
    ]);
  });
});
