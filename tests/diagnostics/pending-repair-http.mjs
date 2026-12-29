import test from 'node:test';
import { createSqliteStorage } from '../../src/storage/sqlite-client.js';
import { runPendingRepairContract } from '../contracts/pending-repair-contract.js';
import { pathToFileURL } from 'node:url';
import { routeFixture } from '../../.local-test/boxed-lllllabc-server-dev/tests/route-fixture.js';

test('保存核对保护契约经过 HTTP、Worker 与真实 SQLite', async t => {
  const fixture = await routeFixture(t);
  const adapter = createSqliteStorage({
    fetchImpl: (url, init) => fixture.request(url.replace(/^\/api\/plugins\/boxed-lllllabc/, ''), init),
  });
  t.diagnostic(JSON.stringify(await runPendingRepairContract(adapter)));
});

const legacyFixture = process.env.BOXED_LEGACY_ROUTE_FIXTURE;
if (legacyFixture) test('新前端连接实际现行版服务器，保留保护记录并显示升级提示', async t => {
  const { routeFixture: createLegacyFixture } = await import(pathToFileURL(legacyFixture));
  const fixture = await createLegacyFixture(t);
  const adapter = createSqliteStorage({
    fetchImpl: (url, init) => fixture.request(url.replace(/^\/api\/plugins\/boxed-lllllabc/, ''), init),
  });
  t.diagnostic(JSON.stringify(await runPendingRepairContract(adapter, { legacyServerOnly: true })));
});
