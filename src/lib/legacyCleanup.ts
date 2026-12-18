// 一次性清理（v0.50.70）：Google Drive 備份完全移除後，把舊版留在裝置上
// 的 Drive 連線憑證與備份 meta 從 Preferences 刪掉，只跑一次（localStorage 標記）。
// 備份包的排除規則（backupCore）保留，確保就算清理前打包也不會外流。
import { Preferences } from '@capacitor/preferences';
import { isLegacyDrivePrefKey } from './backupCore';
import { clearMigratedRepoMemory, formatProjectMap, listRepoMemories } from './ceoMemory';
import { upsertMemory } from './memoryProfile';
import { hasMigratableContent, planProjectMemoryMigration } from './projectMemoryMigrationCore';

const DONE_KEY = 'ai-company-drive-cleanup-v1';

export async function cleanupLegacyDriveCredentials(): Promise<number> {
  try {
    if (localStorage.getItem(DONE_KEY)) return 0;
  } catch {
    /* 讀不到標記就照跑，清理本身冪等 */
  }
  let removed = 0;
  try {
    const { keys } = await Preferences.keys();
    for (const key of keys || []) {
      if (!isLegacyDrivePrefKey(key)) continue;
      try {
        await Preferences.remove({ key });
        removed += 1;
      } catch {
        /* 單一 key 刪不掉不擋啟動 */
      }
    }
  } catch {
    /* Preferences 不可用（網頁預覽）就跳過 */
  }
  try {
    localStorage.setItem(DONE_KEY, '1');
  } catch {
    /* 標記存不下，下次啟動再清一次也無妨 */
  }
  return removed;
}

const MIGRATION_DONE_KEY = 'ai-company-project-memory-migrated-v1';

/**
 * 一次性遷移（v0.50.75）：專案記憶編輯 UI 拿掉後，把既有慣例／筆記／
 * 上次成果／專案地圖併入結構化長期記憶（去重、分段），成功後清除原欄位
 * 避免 CEO prompt 重複注入；歷史與穩定版保留。之後 CEO 自動累積照常。
 * 任一條寫入失敗就不清該 repo、也不標記完成，下次啟動重試（主題帶 hash，冪等）。
 */
export async function migrateProjectMemoryToLongTerm(): Promise<number> {
  try {
    if (localStorage.getItem(MIGRATION_DONE_KEY)) return 0;
  } catch {
    /* 讀不到標記就照跑，遷移本身冪等 */
  }
  let migrated = 0;
  try {
    const mems = await listRepoMemories();
    for (const mem of mems) {
      const input = { ...mem, projectMapText: formatProjectMap(mem.projectMap, 100000) };
      if (!hasMigratableContent(input)) continue;
      const entries = planProjectMemoryMigration([input]);
      let ok = true;
      for (const e of entries) {
        if (!upsertMemory(e)) { ok = false; break; }
        migrated += 1;
      }
      if (!ok) return migrated;
      await clearMigratedRepoMemory(mem.repo);
    }
  } catch {
    return migrated;
  }
  try {
    localStorage.setItem(MIGRATION_DONE_KEY, '1');
  } catch {
    /* 標記存不下，下次啟動再跑一次也無妨（已清欄位、主題去重） */
  }
  return migrated;
}
