/**
 * Standalone Playwright script to capture git mode selector screenshots.
 * Usage: npx tsx client/e2e/capture-git-mode-screenshots.ts
 * Requires: Vite dev server running on port 5174
 *
 * 日本語
 * Git モード選択 UI のスクリーンショットを撮る単体の Playwright スクリプト。
 * 使い方: npx tsx client/e2e/capture-git-mode-screenshots.ts
 * 前提: Vite 開発サーバーがポート 5174 で起動していること。
 *
 * 【補足】テストランナー（playwright test）ではなく、chromium を直接起動する手動実行用スクリプト
 * （PR に添付する画像の作成用）。デーモンは utils/mockDaemon.ts の installMockDaemon でモックし、
 * Git ブランチを持つワークスペースは utils/gitScenario.ts の createGitWorkspaceScenario で用意する。
 * 撮影の流れ: 1 既定表示 → 2 ポップオーバー表示 → 3 新規ブランチ名入力 → 4 ブランチ確定後。
 * 各段階で要素が見つからなければ、その時点の画面を撮って打ち切る。
 * 出力先は client/e2e/test-results/。
 */
import { mkdirSync } from 'node:fs';
import { chromium } from '@playwright/test';
import { installMockDaemon } from './utils/mockDaemon';
import { createGitWorkspaceScenario } from './utils/gitScenario';

const BASE_URL = process.env.PLAYWRIGHT_BASE_URL ?? 'http://127.0.0.1:5174';
const OUT_DIR = 'client/e2e/test-results';
mkdirSync(OUT_DIR, { recursive: true });

async function main() {
  const scenario = createGitWorkspaceScenario();

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 800 },
    });

    await installMockDaemon(page, scenario, { baseURL: BASE_URL });

    console.log('Navigating to', BASE_URL);
    await page.goto(BASE_URL, { waitUntil: 'networkidle' });
    await page.waitForTimeout(2000);

    // Screenshot 1: default state with git chip
    // スクリーンショット 1: Git チップがある既定の状態
    const chip = page.locator('[data-testid="git-mode-chip"]');
    try {
      await chip.waitFor({ state: 'visible', timeout: 10_000 });
      console.log('✓ Git mode chip visible');
    } catch {
      console.log('✗ Git mode chip not found, taking screenshot anyway');
      await page.screenshot({
        path: `${OUT_DIR}/git-mode-1-default.png`,
        animations: 'disabled',
      });
      return;
    }
    await page.screenshot({
      path: `${OUT_DIR}/git-mode-1-default.png`,
      animations: 'disabled',
    });
    console.log('✓ Screenshot 1: default state');

    // Click chip to open popover
    // チップをクリックしてポップオーバーを開く
    await chip.click();
    await page.waitForTimeout(500);

    const popover = page.locator('[data-slot="popover-content"]');
    try {
      await popover.waitFor({ state: 'visible', timeout: 5_000 });
      console.log('✓ Popover visible');
    } catch {
      console.log('✗ Popover not found');
      await page.screenshot({
        path: `${OUT_DIR}/git-mode-2-popover.png`,
        animations: 'disabled',
      });
      return;
    }
    await page.screenshot({
      path: `${OUT_DIR}/git-mode-2-popover.png`,
      animations: 'disabled',
    });
    console.log('✓ Screenshot 2: popover open');

    // Prevent Radix DismissableLayer from closing the popover when
    // interacting inside the portal. Radix uses both pointerdown and
    // focusin heuristics; the portal container fools both.
    // ポータル内を操作したときに Radix の DismissableLayer がポップオーバーを閉じてしまうのを防ぐ。
    // Radix は pointerdown と focusin の両方で「外側の操作か」を推定するが、ポータルのコンテナは
    // その両方を誤判定させてしまう。
    // 【補足】キャプチャフェーズ（第 3 引数 true）でポップオーバー内のイベントの伝播を止める。
    // 文字列で渡しているのは、tsx 実行時に関数をシリアライズする際の変換を避けるため【推測】。
    await page.evaluate(`
    (() => {
      const guard = (e) => {
        const popover = document.querySelector('[data-slot="popover-content"]');
        if (popover && popover.contains(e.target)) {
          e.stopImmediatePropagation();
        }
      };
      document.addEventListener('pointerdown', guard, true);
      document.addEventListener('focusin', guard, true);
    })()
  `);

    // Click "New branch" option
    // 「New branch（新規ブランチ）」の選択肢をクリックする
    const branchOption = popover
      .getByRole('button', { name: /New branch/ })
      .first();
    await branchOption.click();
    await page.waitForTimeout(500);

    const branchInput = page.locator('[data-testid="git-mode-branch-input"]');
    try {
      await branchInput.waitFor({ state: 'visible', timeout: 5_000 });
      console.log('✓ Branch input visible');
    } catch {
      console.log('✗ Branch input not found');
      await page.screenshot({
        path: `${OUT_DIR}/git-mode-debug-no-branch-input.png`,
        animations: 'disabled',
      });
      return;
    }
    await branchInput.fill('feat/git-mode-selector');
    await page.waitForTimeout(300);

    await page.screenshot({
      path: `${OUT_DIR}/git-mode-3-branch-input.png`,
      animations: 'disabled',
    });
    console.log('✓ Screenshot 3: branch input with name');

    // Confirm branch
    // ブランチ名を確定する
    const confirmBtn = page.locator('[data-testid="git-mode-confirm-branch"]');
    await confirmBtn.click();
    await page.waitForTimeout(500);

    await page.screenshot({
      path: `${OUT_DIR}/git-mode-4-branch-selected.png`,
      animations: 'disabled',
    });
    console.log('✓ Screenshot 4: branch selected, chip updated');

    console.log('\nDone! Screenshots saved to', OUT_DIR);
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
