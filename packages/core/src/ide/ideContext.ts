/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpathSync } from 'node:fs';
import { isSubpath } from '../utils/paths.js';
import {
  IDE_MAX_OPEN_FILES,
  IDE_MAX_SELECTED_TEXT_LENGTH,
} from './constants.js';
import type { IdeContext } from './types.js';

// 【補足】このファイルの役割: IDE から届いたコンテキスト（開いているファイル、カーソル、選択テキスト、
// ワークスペースの信頼状態）を保持するストアと、アプリ全体で共有するシングルトン ideContextStore を提供する。
// - 書き込み: ide-client.ts が ide/contextUpdate 通知を受けたとき set() する。
// - 読み出し: core/client.ts（LLM へ送るプロンプトに IDE コンテキストを差分付きで添付）、
//   config/config.ts と packages/cli/src/config/trustedFolders.ts（getWorkspaceTrustScope でフォルダ信頼判定）、
//   packages/cli/src/ui/AppContainer.tsx（subscribe して UI 表示を更新）など。
// 簡易的なオブザーバーパターン（購読者に変更を通知）で実装されている。

// 【補足】購読者のコールバック型。引数が undefined のときはコンテキストがクリアされたことを意味する。
type IdeContextSubscriber = (ideContext?: IdeContext) => void;

// 【補足】IDE コンテキストのストア。workspaceRoots は IDE が開いているワークスペースのルート一覧で、
// 信頼判定（getWorkspaceTrustScope）の範囲決定に使う。subscribers は Set なので同じ関数の二重登録は無視される。
export class IdeContextStore {
  private ideContextState?: IdeContext;
  private workspaceRoots?: readonly string[];
  private readonly subscribers = new Set<IdeContextSubscriber>();

  /**
   * Notifies all registered subscribers about the current IDE context.
   *
   * 日本語
   * 登録済みの全購読者へ、現在の IDE コンテキストを通知する（同期的に順番に呼び出す）。
   */
  private notifySubscribers(): void {
    for (const subscriber of this.subscribers) {
      subscriber(this.ideContextState);
    }
  }

  /**
   * Sets the IDE context and notifies all registered subscribers of the change.
   *
   * 日本語
   * IDE コンテキストを設定し、変更を全購読者に通知する。
   * 【補足】保存前に次の正規化を行う（引数のオブジェクトをその場で書き換える点に注意）:
   *  1. 開いているファイルをタイムスタンプの新しい順に並べ替える。
   *  2. アクティブなファイルは最新の 1 件だけに限定し、他のファイルのカーソル・選択テキストを消す。
   *     最新ファイルが非アクティブなら、どのファイルもアクティブでないとみなす。
   *  3. 選択テキストが上限（16 KiB）を超えたら切り詰めて '... [TRUNCATED]' を付ける。
   *  4. ファイル数を上限（10 件）までに切り詰める。
   * いずれも LLM に送るコンテキストのサイズを抑え、状態の一貫性を保つため。
   * @param newIdeContext The new IDE context from the IDE. （IDE から届いた新しい IDE コンテキスト）
   * 【補足】第 2 引数 workspaceRoots は IDE のワークスペースルート一覧（ide-client.ts が渡す）。
   */
  set(newIdeContext: IdeContext, workspaceRoots?: readonly string[]): void {
    this.workspaceRoots = workspaceRoots;
    const { workspaceState } = newIdeContext;
    if (!workspaceState) {
      this.ideContextState = newIdeContext;
      this.notifySubscribers();
      return;
    }

    const { openFiles } = workspaceState;

    if (openFiles && openFiles.length > 0) {
      // Sort by timestamp descending (newest first)
      // タイムスタンプの降順（新しいものが先頭）に並べ替える
      openFiles.sort((a, b) => b.timestamp - a.timestamp);

      const mostRecentFile = openFiles[0];

      // If the most recent file is not active, then no file is active.
      // 最新のファイルがアクティブでなければ、どのファイルもアクティブではないとみなす。
      if (!mostRecentFile.isActive) {
        openFiles.forEach((file) => {
          file.isActive = false;
          file.cursor = undefined;
          file.selectedText = undefined;
        });
      } else {
        // The most recent file is active. Ensure it's the only one.
        // 最新のファイルはアクティブ。アクティブなのがそれ 1 つだけになるようにする。
        openFiles.forEach((file, index: number) => {
          if (index !== 0) {
            file.isActive = false;
            file.cursor = undefined;
            file.selectedText = undefined;
          }
        });

        if (
          mostRecentFile.selectedText &&
          mostRecentFile.selectedText.length > IDE_MAX_SELECTED_TEXT_LENGTH
        ) {
          mostRecentFile.selectedText =
            mostRecentFile.selectedText.substring(
              0,
              IDE_MAX_SELECTED_TEXT_LENGTH,
            ) + '... [TRUNCATED]';
        }
      }

      if (openFiles.length > IDE_MAX_OPEN_FILES) {
        workspaceState.openFiles = openFiles.slice(0, IDE_MAX_OPEN_FILES);
      }
    }
    this.ideContextState = newIdeContext;
    this.notifySubscribers();
  }

  /**
   * Clears the IDE context and notifies all registered subscribers of the change.
   *
   * 日本語
   * IDE コンテキストをクリアし、変更を全購読者に通知する（IDE との接続が切れたときなど）。
   */
  clear(): void {
    this.ideContextState = undefined;
    this.workspaceRoots = undefined;
    this.notifySubscribers();
  }

  /**
   * Retrieves the current IDE context.
   *
   * 日本語
   * 現在の IDE コンテキストを取得する。
   * 【注意: 実装との差異】@returns には「ファイルがアクティブなら IdeContext、そうでなければ undefined」とあるが、
   * 実装はアクティブなファイルの有無に関係なく保持中の値をそのまま返す（未設定/クリア後のみ undefined）。
   * @returns The `IdeContext` object if a file is active; otherwise, `undefined`. （ファイルがアクティブなら `IdeContext`、そうでなければ `undefined`）
   */
  get(): IdeContext | undefined {
    return this.ideContextState;
  }

  // 【補足】workspaceDir に対する IDE の信頼判定（true/false）だけを返す簡易版。判定不能なら undefined。
  getWorkspaceTrust(workspaceDir: string): boolean | undefined {
    return this.getWorkspaceTrustScope(workspaceDir)?.isTrusted;
  }

  /**
   * The IDE's trust decision for `workspaceDir`, with the IDE workspace root
   * it comes from: the deepest root containing the directory. `root` is
   * absent when the IDE named no roots and the directory is the process cwd.
   *
   * 日本語
   * `workspaceDir` に対する IDE の信頼判定と、その判定の出どころである IDE ワークスペースルート
   * （そのディレクトリを含むルートのうち最も深いもの）を返す。IDE がルートを示しておらず、
   * かつディレクトリがプロセスのカレントディレクトリ（cwd）である場合は `root` を省く。
   * 【補足】判定手順:
   *  1. IDE が信頼状態を送っていなければ undefined（IDE は判断していない）。
   *  2. ルート未指定かつ cwd と文字列一致すれば、そのまま信頼状態を返す。
   *  3. シンボリックリンクを解決した実パス（realpath）で比較する。ルート未指定なら cwd の実パスと一致したときだけ返す。
   *  4. ルートがあれば、そのディレクトリを含むルートのうち最長（最も深い）ものを採用する。含むルートが無ければ undefined。
   *  5. realpath が失敗（存在しないパス等）したら undefined。
   * IDE の信頼判定を、IDE が開いていない無関係なディレクトリへ誤って広げないための仕組み。
   * 呼び出し元: config/config.ts、packages/cli/src/config/trustedFolders.ts。
   */
  getWorkspaceTrustScope(
    workspaceDir: string,
  ): { isTrusted: boolean; root?: string } | undefined {
    const isTrusted = this.get()?.workspaceState?.isTrusted;
    if (isTrusted === undefined) return undefined;
    if (!this.workspaceRoots && workspaceDir === process.cwd()) {
      return { isTrusted };
    }
    try {
      // 【補足】realpathSync.native は OS ネイティブ実装（高速で大文字小文字も実際の表記に正規化される）。無い環境では JS 実装を使う。
      const realpath = realpathSync.native ?? realpathSync;
      const canonicalDir = realpath(workspaceDir);
      if (!this.workspaceRoots) {
        return canonicalDir === realpath(process.cwd())
          ? { isTrusted }
          : undefined;
      }
      let root: string | undefined;
      for (const candidate of this.workspaceRoots) {
        if (
          isSubpath(candidate, canonicalDir) &&
          (root === undefined || candidate.length > root.length)
        ) {
          root = candidate;
        }
      }
      return root === undefined ? undefined : { isTrusted, root };
    } catch {
      return undefined;
    }
  }

  /**
   * Subscribes to changes in the IDE context.
   *
   * When the IDE context changes, the provided `subscriber` function will be called.
   * Note: The subscriber is not called with the current value upon subscription.
   *
   * 日本語
   * IDE コンテキストの変更を購読する。
   *
   * IDE コンテキストが変わると、渡した `subscriber` 関数が呼ばれる。
   * 注意: 購読した時点では、現在の値で subscriber は呼ばれない（必要なら呼び出し側で get() する。
   * packages/cli/src/ui/AppContainer.tsx がその例）。
   *
   * @param subscriber The function to be called when the IDE context changes. （IDE コンテキストの変更時に呼ばれる関数）
   * @returns A function that, when called, will unsubscribe the provided subscriber. （呼び出すと購読を解除する関数。React の useEffect のクリーンアップに渡しやすい形）
   */
  subscribe(subscriber: IdeContextSubscriber): () => void {
    this.subscribers.add(subscriber);
    return () => {
      this.subscribers.delete(subscriber);
    };
  }
}

/**
 * The default, shared instance of the IDE context store for the application.
 *
 * 日本語
 * アプリケーション全体で共有する、IDE コンテキストストアの既定インスタンス。
 * 【補足】ES モジュールは一度だけ評価されるので、モジュールスコープの定数がそのままシングルトンになる。
 */
export const ideContextStore = new IdeContextStore();
