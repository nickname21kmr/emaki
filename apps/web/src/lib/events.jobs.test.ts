import type { Job } from '@emaki/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { isJobRunning, JOB_SHOW_AFTER_MS, jobSlots, useLiveJobs, type JobTimes } from './events';

const job = (over: Partial<Job>): Job => ({
  id: 'j1',
  kind: 'tag',
  status: 'running',
  progress: 0,
  total: 100,
  message: '',
  etaSeconds: null,
  startedAt: '2026-11-28T00:00:00Z',
  finishedAt: null,
  ...over,
});

describe('isJobRunning：只看有没有在跑（useIsJobRunning 的选择器）', () => {
  beforeEach(() => useLiveJobs.getState().reset([]));

  it('同一个任务连着推进度：值一直是 true（布尔值不变，订阅它的组件不重渲染）；任务结束变 false', () => {
    const seen: boolean[] = [];
    const read = () => isJobRunning(useLiveJobs.getState().jobs, 'tag');
    expect(read()).toBe(false);
    // 每条进度事件都换一个 Job 对象（useRunningJob 因此每次都变），这里的值不变
    for (let p = 10; p <= 50; p += 10) {
      useLiveJobs.getState().upsert(job({ progress: p }));
      seen.push(read());
    }
    expect(seen).toEqual([true, true, true, true, true]);
    useLiveJobs.getState().upsert(job({ status: 'done', progress: 100, finishedAt: '2026-11-28T00:01:00Z' }));
    expect(read()).toBe(false);
  });

  it('按种类分开：识别在跑不算查重在跑；排队的、取消的不算', () => {
    const { upsert } = useLiveJobs.getState();
    upsert(job({ id: 'a', kind: 'tag' }));
    upsert(job({ id: 'b', kind: 'dedupe', status: 'queued' }));
    upsert(job({ id: 'c', kind: 'scan', status: 'cancelled' }));
    const jobs = useLiveJobs.getState().jobs;
    expect(isJobRunning(jobs, 'tag')).toBe(true);
    expect(isJobRunning(jobs, 'dedupe')).toBe(false);
    expect(isJobRunning(jobs, 'scan')).toBe(false);
    expect(isJobRunning(jobs, 'thumbnail')).toBe(false);
  });
});

describe('jobSlots：侧栏任务环（跑不到 1 秒的不显示，同一条道接连的任务共用位置）', () => {
  const T = 1_000_000;
  const times = (o: Record<string, [number | null, number | null]>): Record<string, JobTimes> =>
    Object.fromEntries(Object.entries(o).map(([id, [start, end]]) => [id, { start, end }]));

  it('刚开始不到 1 秒的不显示，到点（next）再算', () => {
    const jobs = [job({ id: 'scan', kind: 'scan', total: null })];
    const t = times({ scan: [T, null] });
    expect(jobSlots(jobs, t, T + 500)).toEqual({ slots: [], next: T + JOB_SHOW_AFTER_MS });
    expect(jobSlots(jobs, t, T + 1000).slots).toEqual([{ key: 'io:0', job: jobs[0], progress: null }]);
  });

  it('跑了 1 秒以上的结束后留 2 秒（完成的满环）；同一条道接着跑的下一个接在同一个位置', () => {
    const tag = job({ id: 'tag', kind: 'tag', status: 'done', progress: 3, total: 3 });
    const pose = job({ id: 'pose', kind: 'pose', progress: 1, total: 8 });
    let t = times({ tag: [T, T + 3000] });
    expect(jobSlots([tag], t, T + 4000)).toEqual({ slots: [{ key: 'gpu:0', job: tag, progress: 1 }], next: T + 5000 });
    // 姿势刚开始（不到 1 秒）：还显示刚完成的识别，位置不空出来
    t = times({ tag: [T, T + 3000], pose: [T + 3200, null] });
    expect(jobSlots([tag, pose], t, T + 3500).slots.map((s) => [s.key, s.job.id])).toEqual([['gpu:0', 'tag']]);
    // 姿势跑满 1 秒：同一个位置换成它
    expect(jobSlots([tag, pose], t, T + 4200).slots).toEqual([{ key: 'gpu:0', job: pose, progress: 1 / 8 }]);
    // 到点不留了
    expect(jobSlots([tag], times({ tag: [T, T + 3000] }), T + 5000)).toEqual({ slots: [], next: null });
  });

  it('不到 1 秒就结束的从来不显示，也不留', () => {
    const scan = job({ id: 'scan', kind: 'scan', status: 'done' });
    expect(jobSlots([scan], times({ scan: [T, T + 800] }), T + 900).slots).toEqual([]);
  });

  it('显卡道在前，然后 io 道；连上时已经在跑的马上显示', () => {
    useLiveJobs.getState().reset([job({ id: 'd', kind: 'dedupe' }), job({ id: 't', kind: 'tag' })]);
    const s = useLiveJobs.getState();
    expect(jobSlots(Object.values(s.jobs), s.times, Date.now()).slots.map((x) => x.key)).toEqual(['gpu:0', 'io:0']);
  });

  it('store 记本机看到的开始、结束时间（进度更新不改开始时间）', () => {
    useLiveJobs.getState().reset([]);
    const { upsert } = useLiveJobs.getState();
    upsert(job({ id: 'x' }));
    const start = useLiveJobs.getState().times.x!.start;
    expect(start).not.toBeNull();
    upsert(job({ id: 'x', progress: 50 }));
    expect(useLiveJobs.getState().times.x).toEqual({ start, end: null });
    upsert(job({ id: 'x', status: 'done' }));
    expect(useLiveJobs.getState().times.x!.end).toBeGreaterThanOrEqual(start!);
  });
});

describe('jobSlots 的进度', () => {
  it('进度比总数多（跑的过程中又进来了图）：封顶 100%，不显示 2200%', () => {
    const j = job({ id: 'tag', kind: 'tag', progress: 22, total: 1 });
    expect(jobSlots([j], { tag: { start: 0, end: null } }, 5000).slots[0]!.progress).toBe(1);
  });
});
