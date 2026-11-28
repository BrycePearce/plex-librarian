import { assert, assertEquals } from '@std/assert';
import { runWithScheduledRetries } from './scheduledRun.ts';

Deno.test('scheduled timeouts back off twice from each failure and then stop', () => {
  const timers: Array<{ fire: () => void; delay: number }> = [];
  const runs: Array<() => void> = [];
  const result = runWithScheduledRetries(
    (timeout) => ({ syncId: runs.push(timeout) }),
    (timeout) => {
      runs.push(timeout);
      return Promise.resolve();
    },
    (fire, delay) => {
      timers.push({ fire, delay });
    },
  );
  assertEquals(result, { syncId: 1 });
  assertEquals(timers.length, 0);
  for (const [index, minutes] of [5, 15].entries()) {
    runs[index]();
    assertEquals(timers.length, index + 1);
    const { delay, fire } = timers[index];
    assert(delay >= minutes * 60_000 && delay <= minutes * 66_000);
    fire();
  }
  runs[2]();
  assertEquals(timers.length, 2);
  assertEquals(runs.length, 3);
});

Deno.test('an ineligible retry ends the chain without scheduling another attempt', () => {
  const timers: Array<() => void> = [];
  let checks = 0;
  runWithScheduledRetries(
    (timeout) => {
      timeout();
      return { syncId: 1 };
    },
    () => {
      checks++;
      return Promise.resolve();
    },
    (fire) => {
      timers.push(fire);
    },
  );
  timers.shift()!();
  assertEquals(checks, 1);
  assertEquals(timers.length, 0);
});
