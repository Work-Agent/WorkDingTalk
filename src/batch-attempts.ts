import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export function batchTaskReservation(dataDir: string) {
  const attempts = join(dataDir, 'batch-attempts');
  return async (profile: string, taskId: string): Promise<boolean> => {
    await mkdir(attempts, { recursive: true, mode: 0o700 });
    const file = createHash('sha256').update(JSON.stringify([profile, taskId])).digest('hex') + '.txt';
    try {
      await writeFile(join(attempts, file), new Date().toISOString(), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
  };
}
