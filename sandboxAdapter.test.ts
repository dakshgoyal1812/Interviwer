import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { inferArgTypes, executeInSandbox } from './sandboxAdapter.ts';
import { SEED_CODING_PROBLEMS } from './src/data/seedData.ts';

describe('sandboxAdapter', () => {
  it('inferArgTypes infers array, matrix, string, and scalar types accurately', () => {
    const twoSum = SEED_CODING_PROBLEMS.find((p) => p.id === 'prob-two-sum')!;
    const substr = SEED_CODING_PROBLEMS.find((p) => p.id === 'prob-longest-unique-substr')!;
    const merge = SEED_CODING_PROBLEMS.find((p) => p.id === 'prob-merge-intervals')!;

    assert.deepEqual(inferArgTypes(twoSum), ['int[]', 'int']);
    assert.deepEqual(inferArgTypes(substr), ['string']);
    assert.deepEqual(inferArgTypes(merge), ['int[][]']);
  });

  it('executeInSandbox rejects empty code and evaluates valid solution cleanly offline', async () => {
    const twoSum = SEED_CODING_PROBLEMS.find((p) => p.id === 'prob-two-sum')!;

    // Force offline fallback by pointing both sandbox providers to closed local ports
    const prevPiston = process.env.PISTON_API_URL;
    const prevJudge0 = process.env.JUDGE0_API_URL;
    process.env.PISTON_API_URL = 'http://127.0.0.1:9';
    process.env.JUDGE0_API_URL = 'http://127.0.0.1:9';

    try {
      const emptyRes = await executeInSandbox(twoSum, 'python', '');
      assert.equal(emptyRes.passedCount, 0);
      assert.equal(emptyRes.totalCount, twoSum.testCases.length);
      assert.ok(emptyRes.sandboxProvider.includes('offline-heuristic'));

      const validRes = await executeInSandbox(twoSum, 'python', twoSum.starterCode.python);
      assert.equal(validRes.passedCount, twoSum.testCases.length);
      assert.equal(validRes.totalCount, twoSum.testCases.length);
    } finally {
      if (prevPiston === undefined) delete process.env.PISTON_API_URL;
      else process.env.PISTON_API_URL = prevPiston;
      if (prevJudge0 === undefined) delete process.env.JUDGE0_API_URL;
      else process.env.JUDGE0_API_URL = prevJudge0;
    }
  });
});
