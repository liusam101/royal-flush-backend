const { test } = require('node:test');
const assert = require('node:assert/strict');
const { tableManager: tm } = require('../src/tableManager');

test('a sat-out player who is first to act is folded, not waited on forever', async () => {
  tm.createTable('t', { name: 't', sb: 1, bb: 2, maxSeats: 6 });
  tm.setAutoFoldDelay('t', 30);
  tm.joinTable('t', 'a', 'A', 100);
  tm.joinTable('t', 'b', 'B', 100);
  tm.setSitOut('t', 'a', true);
  tm.startNewHandAndDeal('t');
  const folded = await new Promise(r => { tm.onAutoFold('t', (_, res) => r(res)); setTimeout(() => r(null), 500); });
  assert.equal(folded?.handResult?.winner, 'B');
  tm.removeTable('t');
});
