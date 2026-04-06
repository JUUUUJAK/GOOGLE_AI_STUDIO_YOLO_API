import { randomUUID } from 'crypto';

export type SyncJobStatus = 'queued' | 'running' | 'done' | 'error';

export interface SyncJobState {
  status: SyncJobStatus;
  phase: string;
  filesScanned: number;
  /** 선행 카운트로 알려진 이미지 총량(있으면 진행률 % 계산에 사용) */
  filesTotal?: number;
  percent?: number;
  message: string;
  error?: string;
  updatedAt: number;
}

const jobs = new Map<string, SyncJobState>();
const MAX_JOBS = 50;

function pruneOldJobs(): void {
  if (jobs.size <= MAX_JOBS) return;
  const entries = [...jobs.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
  const drop = entries.length - MAX_JOBS;
  for (let i = 0; i < drop; i++) jobs.delete(entries[i]![0]);
}

export function createSyncJob(): string {
  pruneOldJobs();
  const id = randomUUID();
  jobs.set(id, {
    status: 'queued',
    phase: 'queued',
    filesScanned: 0,
    message: '대기 중',
    updatedAt: Date.now()
  });
  return id;
}

export function updateSyncJob(
  id: string,
  patch: Partial<
    Pick<SyncJobState, 'status' | 'phase' | 'filesScanned' | 'message' | 'error' | 'filesTotal' | 'percent'>
  >
): void {
  const cur = jobs.get(id);
  if (!cur) return;
  jobs.set(id, { ...cur, ...patch, updatedAt: Date.now() });
}

export function getSyncJob(id: string): SyncJobState | undefined {
  return jobs.get(id);
}
