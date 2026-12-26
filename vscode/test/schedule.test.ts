import { afterEach, expect, test, vi } from 'vitest';
import { binding } from '../src/store';
import { Schedule } from '../src/schedule';
afterEach(() => {
  vi.useRealTimers();
});
test('start and recover once, coalesce clicks, honor pause and per-project interval', async () => {
  vi.useFakeTimers();
  const b = binding('0123456789abcdef01234567', '/test');
  let calls = 0;
  const errors = vi.fn();
  const scheduler = new Schedule(
    async () => b,
    async () => {
      if (++calls === 1) {
        b.nextAttempt = Date.now() + 30000;
        throw new Error('offline');
      }
      b.checked = Date.now();
      delete b.nextAttempt;
    },
    errors,
  );
  await scheduler.arm();
  await vi.advanceTimersByTimeAsync(0);
  expect(calls).toBe(1);
  expect(errors).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(29999);
  expect(calls).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(calls).toBe(2);
  await vi.advanceTimersByTimeAsync(300000);
  expect(calls).toBe(3);
  b.minutes = 2;
  await Promise.all([scheduler.trigger(), scheduler.trigger(), scheduler.trigger()]);
  expect(calls).toBe(4);
  await vi.advanceTimersByTimeAsync(120000);
  expect(calls).toBe(5);
  b.paused = true;
  await scheduler.arm();
  await vi.advanceTimersByTimeAsync(7200000);
  expect(calls).toBe(5);
  scheduler.dispose();
});
test('missed intervals produce a single check; auth failure waits for user', async () => {
  vi.useFakeTimers();
  const b = binding('0123456789abcdef01234567', '/test');
  const task = vi.fn(async () => {
    b.checked = Date.now();
  });
  const s = new Schedule(async () => b, task, vi.fn());
  await s.arm();
  await vi.advanceTimersByTimeAsync(0);
  vi.setSystemTime(Date.now() + 3600000);
  await s.arm();
  await vi.advanceTimersByTimeAsync(5000);
  expect(task).toHaveBeenCalledTimes(2);
  b.needsAuth = true;
  await s.arm();
  await vi.advanceTimersByTimeAsync(900000);
  expect(task).toHaveBeenCalledTimes(2);
  s.dispose();
});
