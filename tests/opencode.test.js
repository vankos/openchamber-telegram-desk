'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createOpenCodeClient, normalizeMessage, normalizeSession } = require('../service/lib/opencode');

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
});

test('normalizes OpenCode session records', () => {
  assert.deepEqual(normalizeSession({
    id: 'ses_1',
    title: 'Fix',
    parentID: null,
    directory: '/repo',
    time: { created: 10, updated: 20 },
  }), {
    id: 'ses_1',
    title: 'Fix',
    parentId: null,
    projectId: null,
    directory: '/repo',
    updatedAt: 20,
    archived: false,
  });
  assert.equal(normalizeSession(null), null);
  assert.equal(normalizeSession({ title: 'no id' }), null);
});

test('lists sessions newest first, drops archived items and sends the bearer', async () => {
  const calls = [];
  const client = createOpenCodeClient({
    baseUrl: 'http://127.0.0.1:4096',
    token: 'service-secret',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return json([
        { id: 'ses_old', title: 'Old', time: { updated: 10 } },
        { id: 'ses_new', title: 'New', time: { updated: 30 } },
        { id: 'ses_archived', title: 'Gone', time: { updated: 40, archived: 50 } },
      ]);
    },
  });
  const sessions = await client.listSessions();
  assert.deepEqual(sessions.map((session) => session.id), ['ses_new', 'ses_old']);
  assert.equal(calls[0].options.headers.Authorization, 'Bearer service-secret');
});

test('findArchivedSession returns an archived record while listSessions hides it', async () => {
  const calls = [];
  const client = createOpenCodeClient({
    baseUrl: 'http://127.0.0.1:4096',
    token: 'service-secret',
    fetchImpl: async (url) => {
      calls.push(String(url));
      return json([
        { id: 'ses_new', title: 'New', time: { updated: 30 } },
        { id: 'ses_archived', title: 'Gone', time: { updated: 40, archived: 50 } },
      ]);
    },
  });
  assert.deepEqual(await client.findArchivedSession('ses_archived'), {
    id: 'ses_archived',
    title: 'Gone',
    parentId: null,
    projectId: null,
    directory: null,
    updatedAt: 40,
    archived: true,
  });
  assert.equal(await client.findArchivedSession('ses_new'), null);
  assert.equal(await client.findArchivedSession('ses_missing'), null);
  assert.match(calls[0], /\/api\/session\?archived=true&limit=100$/);
  assert.deepEqual((await client.listSessions()).map((session) => session.id), ['ses_new']);
});

test('reads newest messages and normalizes the user prompt metadata', async () => {
  const calls = [];
  const client = createOpenCodeClient({
    baseUrl: 'http://127.0.0.1:4096',
    token: 'service-secret',
    fetchImpl: async (url) => {
      calls.push(String(url));
      return json({
        data: [
          { id: 'msg_a', type: 'assistant', text: 'Done', time: { created: 30 } },
          {
            id: 'msg_u',
            type: 'user',
            text: 'Fix it',
            metadata: { openchamber: { promptedBy: { sessionID: 'ses_lead' } } },
            time: { created: 20 },
          },
        ],
      });
    },
  });
  const messages = await client.messages('ses_1', { limit: 20 });
  assert.deepEqual(messages.map((message) => message.id), ['msg_a', 'msg_u']);
  assert.equal(messages[1].metadata.openchamber.promptedBy.sessionID, 'ses_lead');
  assert.match(calls[0], /\/api\/session\/ses_1\/message\?limit=20$/);
  assert.equal(normalizeMessage({ id: 'msg_1', type: 'user', text: 'x' }).text, 'x');
  assert.equal(normalizeMessage({ type: 'user' }), null);
});

test('accepts a wrapped { data } session list', async () => {
  const client = createOpenCodeClient({
    baseUrl: 'http://127.0.0.1:4096',
    token: 't',
    fetchImpl: async () => json({ data: [{ id: 'ses_1', title: 'One', time: { updated: 1 } }] }),
  });
  assert.equal((await client.listSessions()).length, 1);
});

test('lists active session ids', async () => {
  const client = createOpenCodeClient({
    baseUrl: 'http://127.0.0.1:4096',
    token: 't',
    fetchImpl: async () => json([{ id: 'ses_1' }, 'ses_2']),
  });
  assert.deepEqual([...(await client.listActiveSessionIds())].sort(), ['ses_1', 'ses_2']);
});

test('fails explicitly when OpenCode refuses a read', async () => {
  const client = createOpenCodeClient({
    baseUrl: 'http://127.0.0.1:4096',
    token: 't',
    fetchImpl: async () => json({ message: 'not allowed' }, 403),
  });
  await assert.rejects(() => client.listSessions(), (error) => {
    assert.equal(error.status, 403);
    assert.equal(error.code, 'OPENCODE_REQUEST_FAILED');
    return true;
  });
});

test('an unavailable client throws OPENCODE_UNAVAILABLE', async () => {
  const client = createOpenCodeClient({ baseUrl: '', token: '' });
  await assert.rejects(() => client.listSessions(), (error) => error.code === 'OPENCODE_UNAVAILABLE');
});

test('lists registered projects from /api/project newest first', async () => {
  const calls = [];
  const client = createOpenCodeClient({
    baseUrl: 'http://127.0.0.1:4096',
    token: 'service-secret',
    fetchImpl: async (url) => {
      calls.push(url);
      return json({ data: [
        { id: 'prj_old', canonical: 'C:\\old', name: 'Old', time: { active: 10, updated: 10 } },
        { id: 'prj_new', worktree: 'C:\\new', time: { active: 20, updated: 20 } },
      ] });
    },
  });
  const projects = await client.listProjects();
  assert.deepEqual(projects.map((project) => project.id), ['prj_new', 'prj_old']);
  assert.equal(projects[0].name, null);
  assert.equal(projects[0].directory, 'C:\\new');
  assert.match(calls[0], /\/api\/project$/);
});

test('normalizes a session location and project id from the OpenCode schema', () => {
  assert.deepEqual(normalizeSession({
    id: 'ses_loc',
    title: 'Located',
    projectID: 'prj_1',
    location: { directory: '/repo/worktree', project: { id: 'prj_1', directory: '/repo' } },
    time: { created: 5, updated: 9 },
  }), {
    id: 'ses_loc',
    title: 'Located',
    parentId: null,
    projectId: 'prj_1',
    directory: '/repo/worktree',
    updatedAt: 9,
    archived: false,
  });
});
