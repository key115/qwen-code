/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { logger } from '../../utils/logger.js';
import * as vscode from 'vscode';
import { Storage } from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割:
// - チャット画面を「エディタータブ（WebviewPanel）」として開くときの、パネル生成・表示・タブ追跡・後始末を担う。
// - providers/WebViewProvider.ts のコンストラクタで `new PanelManager(extensionUri, onDispose)` として生成される
//   （サイドバー版チャットはこのクラスを使わない）。
// - 主な振る舞い:
//   1. 既に Qwen Code のタブがあるエディターグループがあればそこに、無ければ右側に新しいグループを作って開く。
//   2. 開いたグループをロック（lockEditorGroup）し、他のファイルが同じグループに開かれないようにする。
//   3. パネルが閉じられたら、Qwen 用に作った空のグループを自動で閉じる。

// 【補足】Webview が読み込みを許可されるローカルフォルダー（localResourceRoots）の一覧を返す。
// 拡張の dist（webview.js）・assets（アイコン等）・qwen のグローバル一時ディレクトリ・ワークスペースのフォルダー。
// ここに無い場所のファイルは Webview から表示できない（セキュリティ上の制限）。
// WebViewProvider.ts の attachToView()（サイドバー接続時）からも呼ばれる。

export function getLocalResourceRoots(
  extensionUri: vscode.Uri,
  workspaceFolders: readonly vscode.WorkspaceFolder[] | undefined,
): vscode.Uri[] {
  const roots = [
    vscode.Uri.joinPath(extensionUri, 'dist'),
    vscode.Uri.joinPath(extensionUri, 'assets'),
    vscode.Uri.file(Storage.getGlobalTempDir()),
  ];

  if (workspaceFolders && workspaceFolders.length > 0) {
    roots.push(...workspaceFolders.map((folder) => folder.uri));
  }

  return roots;
}

/**
 * Panel and Tab Manager
 * Responsible for managing the creation, display, and tab tracking of WebView Panels
 *
 * 日本語
 * パネルとタブの管理クラス。
 * WebView パネルの生成・表示・タブの追跡を担当する。
 */
export class PanelManager {
  private panel: vscode.WebviewPanel | null = null;
  private panelTab: vscode.Tab | null = null;
  // Best-effort tracking of the group (by view column) that currently hosts
  // the Qwen webview. We update this when creating/revealing the panel and
  // whenever we can capture the Tab from the tab model.
  // Qwen の Webview を現在載せているエディターグループを（ビューカラム番号で）ベストエフォートで追跡する。
  // パネルの作成・表示時と、タブモデルから Tab を取得できたときに更新する。
  // 【補足】ViewColumn は左から 1, 2, 3… と振られるエディターグループの列番号。
  private panelGroupViewColumn: vscode.ViewColumn | null = null;

  // 【補足】onPanelDispose はパネルが閉じられたときに呼ばれるコールバック（WebViewProvider 側の後始末用）。
  constructor(
    private extensionUri: vscode.Uri,
    private onPanelDispose: () => void,
  ) {}

  /**
   * Get the current Panel
   *
   * 日本語
   * 現在のパネルを取得する（未作成・破棄済みなら null）。
   */
  getPanel(): vscode.WebviewPanel | null {
    return this.panel;
  }

  /**
   * Set Panel (for restoration)
   *
   * 日本語
   * パネルを設定する（復元用）。
   * 【補足】VS Code 再起動時にシリアライザー（extension.ts の deserializeWebviewPanel）が渡してきた
   * 既存パネルを、新規作成せずにそのまま管理対象にする。
   */
  setPanel(panel: vscode.WebviewPanel): void {
    logger.log('[PanelManager] Setting panel for restoration');
    this.panel = panel;
  }

  /**
   * Create new WebView Panel
   * @returns Whether it is a newly created Panel
   *
   * 日本語
   * 新しい WebView パネルを作成する。
   * 戻り値は、新たにパネルを作成したかどうか（既にあれば false）。
   * 【補足】処理の流れ:
   *   1. 既存の Qwen Code タブがあるグループを探し、あればそのグループに作る。
   *   2. 無ければ右に新しいグループを作り、そこにパネルを作ってグループをロックする。
   *   3. 新グループの作成に失敗したら、現在のグループにパネルを作る（フォールバック）。
   *   4. アイコンを設定し、少し遅らせてタブ情報を取得する（captureTab）。
   */
  async createPanel(): Promise<boolean> {
    if (this.panel) {
      return false; // Panel already exists （パネルは既に存在する）
    }

    // First, check if there's an existing Qwen Code group
    // まず、既存の Qwen Code グループがあるか確認する
    const existingGroup = this.findExistingQwenCodeGroup();

    if (existingGroup) {
      // If Qwen Code webview already exists in a locked group, create the new panel in that same group
      // Qwen Code の Webview が既にロック済みグループにあるなら、新しいパネルも同じグループに作る
      logger.log(
        '[PanelManager] Found existing Qwen Code group, creating panel in same group',
      );
      // 【補足】createWebviewPanel(viewType, タイトル, 表示位置, オプション)。
      // viewType 'qwenCode.chat' は extension.ts のシリアライザー登録と一致させる必要がある（再起動時の復元に使われる）。
      // enableScripts: Webview 内で JavaScript（React アプリ）を動かすために必須。
      // retainContextWhenHidden: タブが裏に回っても Webview の状態を破棄しない。
      this.panel = vscode.window.createWebviewPanel(
        'qwenCode.chat',
        'Qwen Code',
        { viewColumn: existingGroup.viewColumn, preserveFocus: false },
        {
          enableScripts: true,
          retainContextWhenHidden: true,
          localResourceRoots: getLocalResourceRoots(
            this.extensionUri,
            vscode.workspace.workspaceFolders,
          ),
        },
      );
      // Track the group column hosting this panel
      // このパネルを載せているグループの列番号を記録する
      this.panelGroupViewColumn = existingGroup.viewColumn;
    } else {
      // If no existing Qwen Code group, create a new group to the right of the active editor group
      // 既存の Qwen Code グループが無ければ、アクティブなエディターグループの右に新しいグループを作る
      try {
        // Create a new group to the right of the current active group
        // 現在のアクティブグループの右に新しいグループを作る
        // 【補足】executeCommand は VS Code の組み込みコマンド（コマンドパレットの操作と同じもの）を実行する。
        await vscode.commands.executeCommand('workbench.action.newGroupRight');
      } catch (error) {
        logger.warn(
          '[PanelManager] Failed to create right editor group (continuing):',
          error,
        );
        // Fallback: create in current group
        // フォールバック: 現在のグループに作る
        const activeColumn =
          vscode.window.activeTextEditor?.viewColumn || vscode.ViewColumn.One;
        this.panel = vscode.window.createWebviewPanel(
          'qwenCode.chat',
          'Qwen Code',
          { viewColumn: activeColumn, preserveFocus: false },
          {
            enableScripts: true,
            retainContextWhenHidden: true,
            localResourceRoots: getLocalResourceRoots(
              this.extensionUri,
              vscode.workspace.workspaceFolders,
            ),
          },
        );
        // Lock the group after creation
        // 作成後にグループをロックする
        await this.autoLockEditorGroup();
        return true;
      }

      // Get the new group's view column (should be the active one after creating right)
      // 新しいグループの列番号を取得する（右に作成した直後なので、それがアクティブグループのはず）
      const newGroupColumn = vscode.window.tabGroups.activeTabGroup.viewColumn;

      this.panel = vscode.window.createWebviewPanel(
        'qwenCode.chat',
        'Qwen Code',
        { viewColumn: newGroupColumn, preserveFocus: false },
        {
          enableScripts: true,
          retainContextWhenHidden: true,
          localResourceRoots: getLocalResourceRoots(
            this.extensionUri,
            vscode.workspace.workspaceFolders,
          ),
        },
      );

      // Lock the group after creation
      // 作成後にグループをロックする
      await this.autoLockEditorGroup();

      // Track the newly created group's column
      // 新しく作ったグループの列番号を記録する
      this.panelGroupViewColumn = newGroupColumn;
    }

    // Set panel icon to Qwen logo
    // パネル（タブ）のアイコンを Qwen のロゴにする
    this.panel.iconPath = vscode.Uri.joinPath(
      this.extensionUri,
      'assets',
      'icon.png',
    );

    // Try to capture Tab info shortly after creation so we can track the
    // precise group even if the user later drags the tab between groups.
    // 作成直後に少し遅らせて Tab 情報を取得しておく。こうすると、ユーザーが後でタブを別グループへ
    // ドラッグしても、正確なグループを追跡できる。
    this.captureTab();

    return true; // New panel created （新しいパネルを作成した）
  }

  /**
   * Find the group and view column where the existing Qwen Code webview is located
   * @returns The found group and view column, or undefined if not found
   *
   * 日本語
   * 既存の Qwen Code Webview があるグループと列番号を探す。
   * 見つかればそのグループと列番号を、見つからなければ undefined を返す。
   * 【補足】全グループの全タブを走査し、タブの input.viewType が 'mainThreadWebview-qwenCode.chat'
   * （VS Code 内部で Webview パネルの viewType に接頭辞が付いた値）のものを探す。
   */
  private findExistingQwenCodeGroup():
    | { group: vscode.TabGroup; viewColumn: vscode.ViewColumn }
    | undefined {
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        const input: unknown = (tab as { input?: unknown }).input;
        // 【補足】`inp is { viewType: string }` はユーザー定義型ガード。true を返すと、以降のコードで
        // inp を `{ viewType: string }` 型として扱える（Java の instanceof＋キャストを 1 つにした感覚）。
        const isWebviewInput = (inp: unknown): inp is { viewType: string } =>
          !!inp && typeof inp === 'object' && 'viewType' in inp;

        if (
          isWebviewInput(input) &&
          input.viewType === 'mainThreadWebview-qwenCode.chat'
        ) {
          // Found an existing Qwen Code tab
          // 既存の Qwen Code タブが見つかった
          logger.log('[PanelManager] Found existing Qwen Code group:', {
            viewColumn: group.viewColumn,
            tabCount: group.tabs.length,
            isActive: group.isActive,
          });
          return {
            group,
            viewColumn: group.viewColumn,
          };
        }
      }
    }

    return undefined;
  }

  /**
   * Auto-lock editor group (only called when creating a new Panel)
   * After creating/revealing the WebviewPanel, lock the active editor group so
   * the group stays dedicated (users can still unlock manually). We still
   * temporarily unlock before creation to allow adding tabs to an existing
   * group; this method restores the locked state afterwards.
   *
   * 日本語
   * エディターグループを自動でロックする（新しいパネルを作成したときだけ呼ばれる）。
   * WebviewPanel の作成・表示後にアクティブなエディターグループをロックし、そのグループを Qwen 専用に保つ
   * （ユーザーは手動でロック解除できる）。既存グループにタブを追加できるよう作成前に一時的にロックを解除し、
   * このメソッドで後からロック状態に戻す。
   * 【注意: 実装との差異】このファイル内には「作成前に一時的にロックを解除する」処理は見当たらない。
   * 実際に行っているのはロックコマンドの実行だけ。
   * 【補足】グループをロックすると、そのグループには新しいエディター（ファイル）が開かれなくなる。
   */
  async autoLockEditorGroup(): Promise<void> {
    if (!this.panel) {
      return;
    }

    try {
      // The newly created panel is focused (preserveFocus: false), so this
      // locks the correct, active editor group.
      // 作成したばかりのパネルにはフォーカスがある（preserveFocus: false）ので、これで正しい
      // （アクティブな）エディターグループがロックされる。
      await vscode.commands.executeCommand('workbench.action.lockEditorGroup');
      logger.log('[PanelManager] Group locked after panel creation');
    } catch (error) {
      logger.warn('[PanelManager] Failed to lock editor group:', error);
    }
  }

  /**
   * Show Panel (reveal if exists, otherwise do nothing)
   * @param preserveFocus Whether to preserve focus
   *
   * 日本語
   * パネルを表示する（存在すれば前面に出し、無ければ何もしない）。
   * preserveFocus は、現在のフォーカス（エディターのカーソル等）を維持するかどうか。
   */
  revealPanel(preserveFocus: boolean = true): void {
    if (this.panel) {
      // Prefer revealing in the currently tracked group to avoid reflowing groups.
      // グループの配置が組み替わらないよう、追跡中のグループで表示することを優先する。
      // 【補足】優先順位: キャプチャ済み Tab のグループ → 最後に記録した列番号 → 現在のアクティブグループ。
      // `as unknown as {...}` は型を強制的に読み替える二重キャスト。Tab.group は型定義上の扱いが
      // 環境によって異なり得るため、安全側に optional として読んでいる【推測】。
      const trackedColumn = (
        this.panelTab as unknown as {
          group?: { viewColumn?: vscode.ViewColumn };
        }
      )?.group?.viewColumn as vscode.ViewColumn | undefined;
      const targetColumn: vscode.ViewColumn =
        trackedColumn ??
        this.panelGroupViewColumn ??
        vscode.window.tabGroups.activeTabGroup.viewColumn;
      this.panel.reveal(targetColumn, preserveFocus);
    }
  }

  /**
   * Capture the Tab corresponding to the WebView Panel
   * Used for tracking and managing Tab state
   *
   * 日本語
   * WebView パネルに対応する Tab を取得して保持する。
   * Tab の状態の追跡・管理に使う。
   * 【補足】WebviewPanel 自体は「どのグループに居るか」を直接教えてくれないため、VS Code のタブモデル
   * （tabGroups）から対応する Tab を探し、Tab.group.viewColumn から列番号を得ている。
   */
  captureTab(): void {
    if (!this.panel) {
      return;
    }

    // Capture a reference to the current panel so the deferred callback can
    // detect if the panel was disposed or replaced before it runs.
    // 遅延実行されるコールバックが、実行前にパネルが破棄・置き換えされたかを判定できるよう、
    // 現在のパネルへの参照を控えておく。
    const scheduledPanel = this.panel;

    // Defer slightly so the tab model is updated after create/reveal
    // 作成・表示の後にタブモデルが更新されるよう、少しだけ（50ms）遅らせる
    setTimeout(() => {
      // The panel may have been disposed/replaced before this callback runs.
      // このコールバックの実行前に、パネルが破棄・置き換えされている可能性がある。
      if (!this.panel || this.panel !== scheduledPanel) {
        return;
      }

      const panelTitle = this.panel.title;
      const allTabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs);
      const match = allTabs.find((t) => {
        // Type guard for webview tab input
        // Webview タブの input 用の型ガード
        // 【補足】viewType が 'qwenCode.chat' またはタブのラベルがパネルのタイトルと同じなら一致とみなす。
        // 【推測】findExistingQwenCodeGroup() では 'mainThreadWebview-' 接頭辞付きで比較しているため、
        // 実際にはラベル一致の条件で見つかることが多いと思われる。
        const input: unknown = (t as { input?: unknown }).input;
        const isWebviewInput = (inp: unknown): inp is { viewType: string } =>
          !!inp && typeof inp === 'object' && 'viewType' in inp;
        const isWebview = isWebviewInput(input);
        const sameViewType = isWebview && input.viewType === 'qwenCode.chat';
        const sameLabel = t.label === panelTitle;
        return !!(sameViewType || sameLabel);
      });
      this.panelTab = match ?? null;
      // Update last-known group column if we can read it from the captured tab
      // 取得した Tab から読み取れれば、最後に確認したグループの列番号を更新する
      // 【注意: 実装との差異】条件は `!== null` だけなので、Tab が見つからず undefined のときも
      // panelGroupViewColumn が undefined で上書きされる（「読み取れれば」という説明より広い）。
      try {
        const groupViewColumn = (
          this.panelTab as unknown as {
            group?: { viewColumn?: vscode.ViewColumn };
          }
        )?.group?.viewColumn;
        if (groupViewColumn !== null) {
          this.panelGroupViewColumn = groupViewColumn as vscode.ViewColumn;
        }
      } catch {
        // Best effort only; ignore if the API shape differs
        // ベストエフォートのみ。API の形が違っていても無視する
      }
    }, 50);
  }

  /**
   * Register the dispose event handler for the Panel
   * @param disposables Array used to store Disposable objects
   *
   * 日本語
   * パネルの破棄（dispose）イベントのハンドラーを登録する。
   * disposables は、登録解除用の Disposable を溜めておく配列（後でまとめて dispose される）。
   * 【補足】ユーザーがタブを閉じたときの処理:
   *   1. 片付け対象のグループの列番号を先に控える。
   *   2. 内部状態をクリアし、onPanelDispose コールバックで WebViewProvider に通知する。
   *   3. 50ms 後（タブモデル更新後）、そのグループが空なら閉じる（ロック済みの空列が残るのを防ぐ）。
   */
  registerDisposeHandler(disposables: vscode.Disposable[]): void {
    if (!this.panel) {
      return;
    }

    this.panel.onDidDispose(
      () => {
        // Capture the group we intend to clean up before we clear fields
        // フィールドをクリアする前に、片付ける予定のグループを控えておく
        const targetColumn: vscode.ViewColumn | null =
          // Prefer the group from the captured tab if available
          // 取得済みの Tab からグループが分かればそれを優先する
          ((
            this.panelTab as unknown as {
              group?: { viewColumn?: vscode.ViewColumn };
            }
          )?.group?.viewColumn as vscode.ViewColumn | undefined) ??
          // Fall back to our last-known group column
          // 無ければ最後に記録したグループの列番号を使う
          this.panelGroupViewColumn ??
          null;

        this.panel = null;
        this.panelTab = null;
        this.onPanelDispose();

        // After VS Code updates its tab model, check if that group is now
        // empty (and typically locked for Qwen). If so, close the group to
        // avoid leaving an empty locked column when the user closes Qwen.
        // VS Code がタブモデルを更新した後で、そのグループが空になったか（通常は Qwen 用にロック済み）を確認する。
        // 空なら、ユーザーが Qwen を閉じたときにロックされた空の列が残らないよう、そのグループを閉じる。
        if (targetColumn !== null) {
          const column: vscode.ViewColumn = targetColumn;
          setTimeout(async () => {
            try {
              const groups = vscode.window.tabGroups.all;
              const group = groups.find((g) => g.viewColumn === column);
              // If the group that hosted Qwen is now empty, close it to avoid
              // leaving an empty locked column around. VS Code's stable API
              // does not expose the lock state on TabGroup, so we only check
              // for emptiness here.
              // Qwen を載せていたグループが空になったなら、ロックされた空の列が残らないよう閉じる。
              // VS Code の安定版 API は TabGroup のロック状態を公開していないので、ここでは空かどうかだけを確認する。
              if (group && group.tabs.length === 0) {
                // Focus the group we want to close
                // 閉じたいグループにフォーカスを移す（閉じるコマンドはアクティブグループに作用するため）
                await this.focusGroupByColumn(column);
                // Try closeGroup first; fall back to removeActiveEditorGroup
                // まず closeGroup を試し、失敗したら removeActiveEditorGroup にフォールバックする
                try {
                  await vscode.commands.executeCommand(
                    'workbench.action.closeGroup',
                  );
                } catch {
                  try {
                    await vscode.commands.executeCommand(
                      'workbench.action.removeActiveEditorGroup',
                    );
                  } catch (err) {
                    logger.warn(
                      '[PanelManager] Failed to close empty group after Qwen panel disposed:',
                      err,
                    );
                  }
                }
              }
            } catch (err) {
              logger.warn(
                '[PanelManager] Error while trying to close empty Qwen group:',
                err,
              );
            }
          }, 50);
        }
      },
      null,
      disposables,
    );
  }

  /**
   * Focus the editor group at the given view column by stepping left/right.
   * This avoids depending on Nth-group focus commands that may not exist.
   *
   * 日本語
   * 指定した列番号のエディターグループへ、左右に 1 つずつ移動しながらフォーカスを移す。
   * 「N 番目のグループにフォーカス」系のコマンドは存在しない場合があるため、それに依存しない方法を採っている。
   */
  private async focusGroupByColumn(target: vscode.ViewColumn): Promise<void> {
    const maxHops = 20; // safety guard for unusual layouts （特殊なレイアウトで無限ループしないための安全策）
    let hops = 0;
    while (
      vscode.window.tabGroups.activeTabGroup.viewColumn !== target &&
      hops < maxHops
    ) {
      const current = vscode.window.tabGroups.activeTabGroup.viewColumn;
      if (current < target) {
        await vscode.commands.executeCommand(
          'workbench.action.focusRightGroup',
        );
      } else if (current > target) {
        await vscode.commands.executeCommand('workbench.action.focusLeftGroup');
      } else {
        break;
      }
      hops++;
    }
  }

  /**
   * Register the view state change event handler
   * @param disposables Array used to store Disposable objects
   *
   * 日本語
   * ビュー状態（表示/非表示、アクティブ、列の移動など）の変更イベントのハンドラーを登録する。
   * disposables は、登録解除用の Disposable を溜めておく配列。
   * 【補足】パネルが表示されるたびに captureTab() で Tab と列番号を取り直し、ドラッグ移動にも追従する。
   */
  registerViewStateChangeHandler(disposables: vscode.Disposable[]): void {
    if (!this.panel) {
      return;
    }

    this.panel.onDidChangeViewState(
      () => {
        if (this.panel && this.panel.visible) {
          this.captureTab();
        }
      },
      null,
      disposables,
    );
  }

  /**
   * Dispose Panel
   *
   * 日本語
   * パネルを破棄する。
   */
  dispose(): void {
    this.panel?.dispose();
    this.panel = null;
    this.panelTab = null;
  }
}
