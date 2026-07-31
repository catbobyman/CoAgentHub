import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb, type TestDb } from '../helpers/db.js';
import { EventLog } from '../../src/kernel/events/event-log.js';
import { InboxProjection, toInboxItem } from '../../src/kernel/inbox/projection.js';

let testDb: TestDb;

before(async () => {
  testDb = await createTestDb();
});

after(async () => {
  await testDb?.close();
});

describe('InboxProjection task pagination', () => {
  it('returns every unresolved task notification beyond one page in newest-first order', async () => {
    const eventLog = new EventLog(testDb.db);
    const inbox = new InboxProjection(eventLog);
    const taskId = 'tsk_many_notifications';
    const expectedIds: string[] = [];

    for (let index = 0; index < 225; index += 1) {
      const event = await eventLog.append({
        id: `evt_task_notification_${String(index).padStart(3, '0')}`,
        type: 'notification.task.attention',
        taskId,
        payload: { title: `notification ${index}` },
      });

      if (index % 19 === 0) {
        await inbox.resolve({ item: toInboxItem(event), action: 'test-resolved' });
      } else {
        expectedIds.push(event.id);
      }
    }

    const pending = await inbox.pendingForTask(taskId);

    assert.equal(pending.length, 213);
    assert.deepEqual(
      pending.map((item) => item.id),
      expectedIds.reverse(),
    );
  });
});
