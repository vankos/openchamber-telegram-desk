'use strict';

const path = require('node:path');

// Workspace reads shared by the Telegram menu and the commands. They merge the
// approved OpenCode session read with the session registry that session events
// fill in, then attach the live status Telegram displays.

const normalizeDirectory = (value) => {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return null;
  try {
    return path.normalize(raw);
  } catch {
    return raw;
  }
};

const comparable = (value) => {
  const normalized = normalizeDirectory(value);
  if (!normalized) return '';
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
};

const directoryName = (value) => {
  const raw = normalizeDirectory(value);
  if (!raw) return null;
  const trimmed = raw.replace(/[\\/]+$/, '');
  return path.basename(trimmed) || trimmed;
};

const isInside = (directory, root) => {
  const value = comparable(directory);
  const base = comparable(root);
  if (!value || !base) return false;
  if (value === base) return true;
  const prefix = base.endsWith(path.sep) ? base : `${base}${path.sep}`;
  return value.startsWith(prefix);
};

const mapLimit = async (items, limit, fn) => {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
};

const createWorkspace = ({
  store,
  opencode = null,
  host = null,
  sessionEvents = null,
  logger = null,
  clock = Date.now,
} = {}) => {
  const pendingCounts = () => {
    if (sessionEvents && typeof sessionEvents.pendingCounts === 'function') {
      return sessionEvents.pendingCounts();
    }
    return { questions: 0, permissions: 0, bySession: new Map() };
  };

  const mergeSessions = async ({ includeSubagents = false } = {}) => {
    const map = new Map();
    if (opencode?.available && typeof opencode.listSessions === 'function') {
      try {
        for (const session of await opencode.listSessions()) map.set(session.id, session);
      } catch (error) {
        logger?.debug?.('Could not list OpenCode sessions', { code: error?.code, status: error?.status });
      }
    }
    for (const session of Object.values(store.state.sessionRegistry ?? {})) {
      if (!session?.sessionId || map.has(session.sessionId)) continue;
      map.set(session.sessionId, {
        id: session.sessionId,
        title: session.title ?? null,
        parentId: session.parentId ?? null,
        projectId: session.projectId ?? null,
        directory: session.directory ?? null,
        updatedAt: session.updatedAt ?? 0,
        archived: false,
      });
    }
    return [...map.values()].filter((session) => includeSubagents || session.parentId == null);
  };

  const statusFor = async (sessions, { withStatus = true, statusLimit = 100 } = {}) => {
    if (!withStatus) return sessions;
    const pending = pendingCounts();
    let active = null;
    if (opencode?.available && typeof opencode.listActiveSessionIds === 'function') {
      try {
        active = await opencode.listActiveSessionIds();
      } catch {
        active = null;
      }
    }
    const needHostStatus = active === null && host?.available;
    const statuses = await mapLimit(sessions, 5, async (session, index) => {
      if ((pending.bySession.get(session.id) ?? 0) > 0) return 'waiting';
      const registry = store.state.sessionRegistry[session.id];
      if (registry?.status === 'failed') return 'failed';
      if (active?.has(session.id)) return 'busy';
      if (needHostStatus && index < 8) {
        try {
          const result = await host.sessions.status(session.id);
          if (result?.status === 'waiting' || result?.status === 'busy' || result?.status === 'idle') return result.status;
        } catch {
          // fall back to the registry
        }
      }
      return registry?.status ?? 'idle';
    });
    return sessions.map((session, index) => ({
      ...session,
      status: statuses[index],
      pendingCount: pending.bySession.get(session.id) ?? 0,
    }));
  };

  const sessionBelongsTo = (session, project) => {
    if (!session || !project) return false;
    if (session.projectId && project.id && session.projectId === project.id) return true;
    if (project.synthetic && project.directory) {
      return comparable(session.directory) === comparable(project.directory);
    }
    return session.directory && project.directory ? isInside(session.directory, project.directory) : false;
  };

  const listSessions = async ({
    includeSubagents = false,
    withStatus = true,
    limit = 200,
    project = null,
    projectId = null,
    projectDirectory = null,
    statusLimit = 100,
  } = {}) => {
    let target = project;
    if (!target && (projectId || projectDirectory)) {
      const projects = await listProjects();
      target = projects.find((entry) => (projectId && entry.id === projectId)
        || (projectDirectory && comparable(entry.directory) === comparable(projectDirectory)))
        ?? (projectDirectory
          ? { id: projectId ?? null, name: directoryName(projectDirectory), directory: projectDirectory, synthetic: true }
          : null);
    }
    const all = (await mergeSessions({ includeSubagents }))
      .filter((session) => !target || sessionBelongsTo(session, target))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .slice(0, Math.max(1, Math.min(500, Number(limit) || 200)));
    return statusFor(all, { withStatus, statusLimit });
  };

  const listProjects = async () => {
    let registered = [];
    if (opencode?.available && typeof opencode.listProjects === 'function') {
      try {
        registered = await opencode.listProjects();
      } catch (error) {
        logger?.debug?.('Could not list OpenCode projects', { code: error?.code, status: error?.status });
      }
    }
    const sessions = await mergeSessions();
    const projects = [];
    const add = (project) => {
      if (!project?.directory) return;
      if (projects.some((entry) => entry.id === project.id
        || comparable(entry.directory) === comparable(project.directory))) return;
      projects.push(project);
    };
    for (const project of registered) {
      add({
        id: project.id,
        name: project.name || directoryName(project.directory) || project.id,
        directory: project.directory,
        updatedAt: project.updatedAt ?? 0,
        synthetic: false,
      });
    }
    // Projects are registered when a session or a worktree is opened. The
    // session read is a fallback for older hosts that do not expose
    // /api/project yet, and it also keeps sessions visible if a project row is
    // missing.
    for (const session of sessions) {
      const directory = normalizeDirectory(session.directory);
      if (!directory) continue;
      if (projects.some((project) => sessionBelongsTo(session, project))) continue;
      add({
        id: session.projectId || `dir:${directory}`,
        name: directoryName(directory) || session.projectId || directory,
        directory,
        updatedAt: session.updatedAt ?? 0,
        synthetic: !session.projectId,
      });
    }
    const topLevel = sessions.filter((session) => session.parentId == null);
    for (const project of projects) {
      project.sessionCount = topLevel.filter((session) => sessionBelongsTo(session, project)).length;
    }
    return projects.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
      || String(a.name ?? a.id).localeCompare(String(b.name ?? b.id)));
  };

  const sessionById = async (sessionId) => {
    if (typeof sessionId !== 'string' || !sessionId) return null;
    const merged = await mergeSessions({ includeSubagents: true });
    const found = merged.find((session) => session.id === sessionId);
    if (found) return found;
    const registry = store.state.sessionRegistry?.[sessionId];
    if (!registry) return null;
    return {
      id: sessionId,
      title: registry.title ?? null,
      parentId: registry.parentId ?? null,
      projectId: registry.projectId ?? null,
      directory: registry.directory ?? null,
      updatedAt: registry.updatedAt ?? 0,
    };
  };

  const projectForSession = async (sessionOrId) => {
    const session = typeof sessionOrId === 'string' ? await sessionById(sessionOrId) : sessionOrId;
    if (!session) return null;
    const projects = await listProjects();
    const found = projects.find((project) => sessionBelongsTo(session, project));
    if (found) return found;
    const directory = normalizeDirectory(session.directory);
    if (!directory) return null;
    return {
      id: session.projectId ?? null,
      name: directoryName(directory) || directory,
      directory,
      synthetic: !session.projectId,
      sessionCount: 0,
    };
  };

  return {
    mergeSessions,
    listProjects,
    listSessions,
    sessionById,
    projectForSession,
    sessionBelongsTo,
    directoryName,
    isInside,
    now: clock,
  };
};

module.exports = {
  createWorkspace,
  directoryName,
  isInside,
  mapLimit,
  normalizeDirectory,
};
