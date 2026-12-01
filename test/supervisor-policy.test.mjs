import test from 'node:test';
import assert from 'node:assert/strict';
import { createRestartPolicy } from '../lib/supervisor-policy.js';

test('delays grow exponentially from the base delay', () => {
  const policy = createRestartPolicy({ maxFailures: 5, baseDelay: 1000, maxDelay: 15000 });
  assert.deepEqual(
    [policy.nextDelay(), policy.nextDelay(), policy.nextDelay(), policy.nextDelay()],
    [1000, 2000, 4000, 8000],
  );
});

test('the delay is capped at maxDelay', () => {
  const policy = createRestartPolicy({ maxFailures: 5, baseDelay: 1000, maxDelay: 15000 });
  for (let i = 0; i < 4; i += 1) policy.nextDelay();
  assert.equal(policy.nextDelay(), 15000, '16000 would exceed the cap');
});

test('the policy gives up after maxFailures', () => {
  const policy = createRestartPolicy({ maxFailures: 3, baseDelay: 1000, maxDelay: 15000 });
  assert.notEqual(policy.nextDelay(), null);
  assert.notEqual(policy.nextDelay(), null);
  assert.notEqual(policy.nextDelay(), null);
  assert.equal(policy.nextDelay(), null, 'fourth failure exceeds the budget');
});

test('a successful start resets the failure budget', () => {
  const policy = createRestartPolicy({ maxFailures: 2, baseDelay: 1000, maxDelay: 15000 });
  assert.equal(policy.nextDelay(), 1000);
  assert.equal(policy.nextDelay(), 2000);
  assert.equal(policy.nextDelay(), null);

  policy.reset();
  assert.equal(policy.failures, 0);
  assert.equal(policy.nextDelay(), 1000, 'start over from the base delay');
});

test('failures are counted', () => {
  const policy = createRestartPolicy({ maxFailures: 5 });
  policy.nextDelay();
  policy.nextDelay();
  assert.equal(policy.failures, 2);
  assert.equal(policy.maxFailures, 5);
});

test('an invalid budget is rejected', () => {
  assert.throws(() => createRestartPolicy({ maxFailures: 0 }), RangeError);
  assert.throws(() => createRestartPolicy({ maxFailures: 1.5 }), RangeError);
});
