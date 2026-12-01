const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isId = value => typeof value === 'string' && idPattern.test(value);
const isRef = value => typeof value === 'string' && value.trim() !== '' && value.length <= 4096 && !value.includes('\0');
const isName = value => typeof value === 'string' && value.trim() !== '' && value.length <= 60 && !/[\u0000-\u001f\u007f]/.test(value);
const PROJECT_PAGE_SIZE = 200;
const SESSION_PAGE_SIZE = 500;
const SNAPSHOT_MAX_BYTES = 48 * 1024;
const KV_MAX_BYTES = 64 * 1024;
const publicErrors = new Set([
  'UNSUPPORTED_CAPABILITY', 'PERMISSION_DENIED', 'HOST_NOT_READY', 'TARGET_UNAVAILABLE',
  'INVALID_PARAMS', 'STORAGE_UNAVAILABLE', 'STORAGE_FULL', 'STORAGE_FORMAT',
  'GROUP_CHANGED', 'GROUP_NOT_EMPTY', 'GROUP_EXISTS', 'INVALID_GROUP_NAME',
  'REMOTE_OPEN_UNAVAILABLE', 'OPEN_UNAVAILABLE', 'NO_SESSION_CONTEXT',
  'REMOTE_DEVICE_OFFLINE', 'REMOTE_DISABLED', 'REMOTE_ACCESS_REVOKED', 'REMOTE_UNSUPPORTED',
  'REMOTE_TIMEOUT', 'REMOTE_LINK_REQUIRED', 'DEVICE_LINK_NOT_READY', 'REMOTE_UNAVAILABLE',
  'DEVICE_DISCOVERY_FAILED', 'REMOTE_INVALID_RESPONSE', 'REMOTE_PAYLOAD_TOO_LARGE',
  'HOST_TOOL_FAILED', 'INTERNAL', 'HISTORY_SCOPE_DENIED',
]);

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

function errorCode(error) {
  return publicErrors.has(error?.code) ? error.code : 'HOST_NOT_READY';
}

// Item identity carries the computer, so the same directory on two computers
// stays two different items. "local" is this computer; other ids come from the
// account's device list.
const projectKey = (deviceId, path) => deviceId === 'local' ? `p:local:${path}` : `p:dev:${deviceId}:${path}`;
const sessionKey = (deviceId, id) => deviceId === 'local' ? `s:local:${id}` : `s:dev:${deviceId}:${id}`;

function parseKey(key) {
  if (!isRef(key)) fail('INVALID_PARAMS');
  if (key.startsWith('p:local:')) return { kind: 'project', deviceId: 'local', ref: key.slice(8) };
  if (key.startsWith('s:local:')) return { kind: 'session', deviceId: 'local', ref: key.slice(8) };
  const match = /^([ps]):dev:([^:]{1,256}):([\s\S]+)$/.exec(key);
  if (!match || !isRef(match[3])) fail('INVALID_PARAMS');
  return { kind: match[1] === 'p' ? 'project' : 'session', deviceId: match[2], ref: match[3] };
}

async function readKv() {
  try {
    const response = await fetch('/kv', { cache: 'no-store' });
    if (!response.ok) fail('STORAGE_UNAVAILABLE');
    return await response.json();
  } catch {
    fail('STORAGE_UNAVAILABLE');
  }
}

async function readGrouping() {
  const kv = await readKv();
  // /kv belongs to this installation, account and computer. Keep sibling keys
  // so writing the grouping never erases other plugin state.
  const { projectGroups, ...rest } = kv;
  if (projectGroups === undefined) return { state: { version: 3, revision: '', spaces: [], items: [] }, rest };
  const state = projectGroups;
  if (!isId(state.revision)) fail('STORAGE_FORMAT');

  // v3 renamed `groups` to `spaces`. A conversation may also carry the project
  // it belongs to as a third element, so it can be listed outside its project.
  const declared = state.version === 3 ? state.spaces : state.groups;
  if (!Array.isArray(declared)) fail('STORAGE_FORMAT');
  const ids = new Set();
  const names = new Set();
  for (const space of declared) {
    if (!isId(space?.id) || !isName(space.name) || ids.has(space.id) || names.has(space.name)) fail('STORAGE_FORMAT');
    ids.add(space.id);
    names.add(space.name);
  }
  const spaces = declared.map(({ id, name }) => ({ id, name }));

  if (state.version === 1) {
    if (!Array.isArray(state.assignments)) fail('STORAGE_FORMAT');
    const items = [];
    for (const entry of state.assignments) {
      if (!Array.isArray(entry) || entry.length !== 2 || !isRef(entry[0]) || !ids.has(entry[1])) fail('STORAGE_FORMAT');
      items.push([projectKey('local', entry[0]), entry[1]]);
    }
    return { state: { version: 3, revision: state.revision, spaces, items }, rest };
  }
  if (!Array.isArray(state.items)) fail('STORAGE_FORMAT');
  const keys = new Set();
  for (const entry of state.items) {
    if (!Array.isArray(entry) || (entry.length !== 2 && entry.length !== 3) || keys.has(entry[0])) {
      fail('STORAGE_FORMAT');
    }
    const parsed = parseKey(entry[0]);
    // A conversation may sit in 未分组 (''), a project never does.
    if (parsed.kind === 'session' ? (entry[1] !== '' && !ids.has(entry[1])) : !ids.has(entry[1])) {
      fail('STORAGE_FORMAT');
    }
    if (entry.length === 3 && (parsed.kind !== 'session' || !isRef(entry[2]))) fail('STORAGE_FORMAT');
    keys.add(entry[0]);
  }
  return { state: { version: 3, revision: state.revision, spaces, items: state.items }, rest };
}

async function writeKv(body) {
  let response;
  try {
    response = await fetch('/kv', { method: 'PUT', body });
  } catch {
    fail('STORAGE_UNAVAILABLE');
  }
  if (response.status === 413) fail('STORAGE_FULL');
  if (!response.ok) fail('STORAGE_UNAVAILABLE');
}

const byteLength = value => new TextEncoder().encode(value).length;

async function writeGrouping(state, rest) {
  const { projectGroupsSnapshot, ...settings } = rest;
  const value = { ...settings, projectGroups: state };
  const withSnapshot = JSON.stringify({ ...value, projectGroupsSnapshot });
  await writeKv(byteLength(withSnapshot) <= KV_MAX_BYTES ? withSnapshot : JSON.stringify(value));
  return state;
}

function snapshotFrom(value) {
  return value?.version === 1 && Array.isArray(value.tasks) ? value : { version: 1, directory: null, tasks: [] };
}

async function readSnapshot() {
  const { state, rest } = await readGrouping();
  const { directory, tasks } = snapshotFrom(rest.projectGroupsSnapshot);
  return { state, directory, tasks };
}

function saveSnapshot(update) {
  return queueWrite(async () => {
    const { projectGroupsSnapshot, ...kv } = await readKv();
    const snapshot = update(snapshotFrom(projectGroupsSnapshot));
    const fits = candidate => byteLength(JSON.stringify(candidate)) <= SNAPSHOT_MAX_BYTES
      && byteLength(JSON.stringify({ ...kv, projectGroupsSnapshot: candidate })) <= KV_MAX_BYTES;
    const next = { ...snapshot, tasks: [] };
    if (!fits(next)) return;
    for (const entry of snapshot.tasks) {
      next.tasks.push(entry);
      if (!fits(next)) next.tasks.pop();
    }
    if (JSON.stringify(next) !== JSON.stringify(projectGroupsSnapshot)) {
      await writeKv(JSON.stringify({ ...kv, projectGroupsSnapshot: next }));
    }
  }).catch(() => {});
}

async function hostTool(server, tool, args) {
  if (typeof cindy.host?.call !== 'function') fail('UNSUPPORTED_CAPABILITY');
  const result = await cindy.host.call(server, tool, args);
  const text = result?.content?.find(block => block.type === 'text')?.text;
  let value;
  try { value = JSON.parse(text); } catch { fail('HOST_NOT_READY'); }
  if (result?.isError || value?.ok !== true) {
    throw Object.assign(new Error('Host tool failed'), { code: value?.errorCode ?? 'HOST_NOT_READY' });
  }
  return value;
}

const localDevice = { deviceId: 'local', deviceName: '本机', local: true, available: true };
const canReuse = code => !['PERMISSION_DENIED', 'HISTORY_SCOPE_DENIED', 'REMOTE_ACCESS_REVOKED', 'REMOTE_DISABLED', 'remote_control_off', 'control_off', 'NOT_FOUND'].includes(code);

// Opening a conversation by id is newer than the read-only listing, so detect it
// at runtime and keep the listing usable on hosts that do not have it yet.
const canOpenSession = () => typeof cindy.observe?.openSession === 'function';

async function listDevices() {
  try {
    const value = await hostTool('cindy_helper', 'list_history_devices', {});
    if (!Array.isArray(value.devices)) fail('HOST_NOT_READY');
    const devices = value.devices.filter(device => isRef(device?.deviceId) && typeof device.deviceName === 'string')
      .map(device => device.local === true ? { ...device, deviceId: 'local' } : device);
    return { devices: devices.length ? devices : [localDevice] };
  } catch (error) {
    return { devices: [localDevice], error: error.code ?? 'HOST_NOT_READY' };
  }
}

async function localProjects() {
  if (typeof cindy.targets?.list !== 'function') fail('UNSUPPORTED_CAPABILITY');
  const result = await cindy.targets.list({ targetKind: 'project' });
  if (!Array.isArray(result?.targets)) fail('HOST_NOT_READY');
  return result.targets.filter(project => project?.kind === 'project' && isRef(project.id)).map(project => ({
    key: projectKey('local', project.id),
    kind: 'project',
    deviceId: 'local',
    name: typeof project.label === 'string' && project.label ? project.label : project.id,
    ref: project.id,
  }));
}

async function remoteProjects(deviceId) {
  const projects = [];
  let offset = 0;
  while (true) {
    const value = await hostTool('cindy_helper', 'list_projects', {
      device: deviceId, include_hidden: false, limit: PROJECT_PAGE_SIZE, offset,
    });
    if (!Array.isArray(value.projects)) fail('HOST_NOT_READY');
    projects.push(...value.projects);
    if (!Number.isSafeInteger(value.next_offset) || value.next_offset <= offset) break;
    offset = value.next_offset;
  }
  return projects
    .filter(project => project?.exists !== false && isRef(project.project_path))
    .map(project => ({
      key: projectKey(deviceId, project.project_path),
      kind: 'project',
      deviceId,
      name: project.alias || project.directory_name || project.project_path.split('/').filter(Boolean).at(-1) || project.project_path,
      ref: project.project_path,
    }));
}

async function collectProjects(devices) {
  const results = await Promise.all(devices.map(async device => {
    if (device.available === false) {
      return { error: { deviceId: device.deviceId, code: device.unavailableReason ?? 'REMOTE_UNAVAILABLE' } };
    }
    try {
      return { items: device.local ? await localProjects() : await remoteProjects(device.deviceId) };
    } catch (error) {
      return { error: { deviceId: device.deviceId, code: error.code ?? 'HOST_NOT_READY' } };
    }
  }));
  return { items: results.flatMap(result => result.items ?? []), errors: results.flatMap(result => result.error ?? []) };
}

const visibleSession = session => session && !session.companion && !session.hiddenAt
  && session.status !== 'deleted' && session.orcaRole !== 'worker';
const standalone = session => visibleSession(session) && session.workspaceKind !== 'project';
const projectSession = session => visibleSession(session) && session.workspaceKind === 'project';
const dirName = value => value.split(/[\\/]/).filter(Boolean).at(-1) || value;
const hasProjectDir = session => projectSession(session) && isRef(session.workingDir);

const sessionRefOf = (value, deviceId) => {
  const prefix = deviceId + '::';
  return typeof value === 'string' && value.startsWith(prefix) ? value.slice(prefix.length) : value;
};

/** One computer's session page: local answers flat, other computers answer per group. */
function sessionPage(value, deviceId) {
  if (Array.isArray(value?.groups)) {
    const group = value.groups.find(entry => entry?.deviceId === deviceId || (deviceId === 'local' && entry?.local === true));
    if (group?.ok !== true || !Array.isArray(group.sessions)) fail(group?.errorCode ?? 'HOST_NOT_READY');
    return { sessions: group.sessions, cursor: group.nextCursor ?? null, more: group.hasMore === true };
  }
  if (!Array.isArray(value?.sessions)) fail('HOST_NOT_READY');
  return { sessions: value.sessions, cursor: value.nextCursor ?? null, more: value.hasMore === true };
}

/**
 * Read a computer's sessions page by page. The source caps a page by bytes as
 * well as rows, so a short page can still have more; only hasMore === false
 * proves the listing is complete.
 */
async function listDeviceSessions(deviceId, workdir) {
  const sessions = [];
  const cursors = new Set();
  let cursor = null;
  while (true) {
    let next;
    try {
      const value = await hostTool('cindy_helper', 'list_sessions', {
        device: deviceId,
        limit: SESSION_PAGE_SIZE,
        time_field: 'activity',
        order: 'desc',
        ...(workdir ? { workdir } : {}),
        ...(cursor ? { cursor } : {}),
      });
      next = sessionPage(value, deviceId);
    } catch (error) {
      if (!sessions.length || !canReuse(error.code)) throw error;
      break;
    }
    sessions.push(...next.sessions);
    if (!next.more) return { sessions, complete: true };
    if (!next.cursor || cursors.has(next.cursor)) break;
    cursor = next.cursor;
    cursors.add(cursor);
  }
  return { sessions, complete: false };
}

async function collectSessions(devices) {
  const index = new Map();
  await Promise.all(devices.map(async device => {
    if (device.available === false) {
      index.set(device.deviceId, { complete: false, error: device.unavailableReason });
      return;
    }
    try {
      index.set(device.deviceId, await listDeviceSessions(device.deviceId));
    } catch (error) {
      index.set(device.deviceId, { complete: false, error: error.code });
    }
  }));
  const items = [];
  for (const device of devices) {
    const entry = index.get(device.deviceId);
    if (!entry?.sessions) continue;
    for (const session of entry.sessions) {
      if (!standalone(session) || typeof session.id !== 'string') continue;
      const id = sessionRefOf(session.id, device.deviceId);
      items.push({
        key: sessionKey(device.deviceId, id),
        kind: 'session',
        deviceId: device.deviceId,
        name: typeof session.title === 'string' ? session.title : '',
        ref: id,
        archived: session.status === 'archived',
        lastActivityAt: typeof session.lastActivityAt === 'string' ? session.lastActivityAt : session.updatedAt ?? '',
      });
    }
  }
  return { items, index };
}

/** Project rows for a computer whose registered catalog needs a bound task. */
function directoryProjects(deviceId, sessions) {
  const dirs = new Map();
  for (const session of sessions) {
    if (!hasProjectDir(session)) continue;
    const path = session.workingDir;
    const key = projectKey(deviceId, path);
    if (!dirs.has(key)) dirs.set(key, {
      key, kind: 'project', deviceId, ref: path, recentDirectory: true, name: dirName(path),
    });
  }
  return [...dirs.values()];
}

/**
 * Task counts per project, so the page can hide projects with nothing in them.
 * A session counts for the longest project path it sits under, which also
 * catches managed worktrees. Only a fully read listing can prove emptiness.
 */
function countSessions(projects, index) {
  const counts = {};
  const refs = projects
    .map(project => ({ key: project.key, deviceId: project.deviceId, ref: project.ref }))
    .sort((a, b) => b.ref.length - a.ref.length);
  for (const [deviceId, entry] of index) {
    if (!entry.complete || !Array.isArray(entry.sessions)) continue;
    const own = refs.filter(project => project.deviceId === deviceId);
    if (!own.length) continue;
    const local = new Map(own.map(project => [project.key, { all: 0, active: 0 }]));
    for (const session of entry.sessions) {
      if (!hasProjectDir(session)) continue;
      const owner = own.find(project => session.workingDir === project.ref || session.workingDir.startsWith(project.ref + '/'));
      if (!owner) continue;
      const count = local.get(owner.key);
      count.all += 1;
      if (session.status !== 'archived') count.active += 1;
    }
    for (const [key, count] of local) counts[key] = count;
  }
  return counts;
}

async function readDirectory() {
  const [{ state, directory: previous }, discovery] = await Promise.all([readSnapshot(), listDevices()]);
  const devices = discovery.error && canReuse(discovery.error)
    ? [...discovery.devices, ...(previous?.devices ?? []).filter(device => !device.local)
      .map(device => ({ ...device, available: false }))]
    : discovery.devices;
  const [projects, sessions] = await Promise.all([collectProjects(devices), collectSessions(devices)]);
  // list_projects needs a bound task, which a sidebar page does not have.
  // Fall back to every project directory its sessions name, never a top-N window.
  const projectRows = new Map(projects.items.map(project => [project.key, project]));
  const sessionRows = new Map(sessions.items.map(session => [session.key, session]));
  const incompleteProjects = new Set();
  for (const error of projects.errors) {
    if (!canReuse(error.code)) continue;
    const entry = sessions.index.get(error.deviceId);
    if (error.code === 'NO_SESSION_CONTEXT' && entry?.sessions) {
      for (const item of directoryProjects(error.deviceId, entry.sessions)) projectRows.set(item.key, item);
      if (entry.complete) continue;
    }
    if (canReuse(entry?.error)) incompleteProjects.add(error.deviceId);
  }
  let stale = false;
  for (const project of previous?.projects ?? []) {
    if (!incompleteProjects.has(project.deviceId) || projectRows.has(project.key)) continue;
    projectRows.set(project.key, project);
    stale = true;
  }
  for (const session of previous?.sessions ?? []) {
    const entry = sessions.index.get(session.deviceId);
    if (!entry || entry.complete || !canReuse(entry.error) || sessionRows.has(session.key)) continue;
    sessionRows.set(session.key, session);
    stale = true;
  }
  const allProjects = [...projectRows.values()];
  const counts = countSessions(allProjects, sessions.index);
  for (const project of allProjects) {
    const entry = sessions.index.get(project.deviceId);
    const previousCount = previous?.counts?.[project.key];
    if (previousCount && entry && !entry.sessions && canReuse(entry.error)) {
      counts[project.key] = previousCount;
      stale = true;
    }
  }
  const directory = {
    devices: devices.map(({ deviceId, deviceName, local, available }) => ({ deviceId, deviceName, local: local === true, available: available !== false })),
    projects: allProjects,
    sessions: [...sessionRows.values()],
    counts,
  };
  await saveSnapshot(snapshot => ({
    ...snapshot, directory, tasks: snapshot.tasks.filter(([key]) => projectRows.has(key)),
  }));
  return { state, capabilities: { openSession: canOpenSession() }, ...directory, stale };
}


async function saveGrouping(args) {
  const { action, expectedRevision, requestId, groupId, key } = args;
  if (!isId(requestId) || (expectedRevision !== '' && !isId(expectedRevision))) fail('INVALID_PARAMS');
  const { state, rest } = await readGrouping();
  if (state.revision === requestId) return { state };
  if (state.revision !== expectedRevision) fail('GROUP_CHANGED');

  const spaces = new Map(state.spaces.map(space => [space.id, space.name]));
  // Entries are [key, spaceId] or [sessionKey, spaceId, projectKey].
  const items = new Map(state.items.map(entry => [entry[0], entry]));
  if (action === 'create' || action === 'rename') {
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    if (!isName(name)) fail('INVALID_GROUP_NAME');
    const id = action === 'create' ? requestId : groupId;
    if (action === 'rename' && !spaces.has(id)) fail('GROUP_CHANGED');
    if (name === '未分组' || [...spaces].some(([other, existing]) => other !== id && existing === name)) fail('GROUP_EXISTS');
    spaces.set(id, name);
    if (action === 'create' && key !== undefined) {
      const item = parseKey(key);
      if (!isRef(item.ref)) fail('INVALID_PARAMS');
      items.set(key, [key, id, ...(item.kind === 'session' && isRef(args.parent) ? [args.parent] : [])]);
    }
  } else if (action === 'remove') {
    if (!spaces.has(groupId)) fail('GROUP_CHANGED');
    for (const [itemKey, entry] of items) {
      if (entry[1] !== groupId) continue;
      if (args.releaseItems !== true) fail('GROUP_NOT_EMPTY');
      items.delete(itemKey);
    }
    spaces.delete(groupId);
  } else if (action === 'assign') {
    const parsed = parseKey(key);
    const target = typeof groupId === 'string' ? groupId : '';
    if (target !== '' && !spaces.has(target)) fail('INVALID_PARAMS');
    // A conversation can go back to following its project instead of holding
    // its own space, which the page offers as the first menu item.
    if (parsed.kind === 'session' && args.inherit === true) items.delete(key);
    else if (parsed.kind === 'session') items.set(key, [key, target, ...(isRef(args.parent) ? [args.parent] : [])]);
    else if (target === '') items.delete(key);
    else items.set(key, [key, target]);
  } else {
    fail('INVALID_PARAMS');
  }

  return { state: await writeGrouping({
    version: 3,
    revision: requestId,
    spaces: [...spaces].map(([id, name]) => ({ id, name })),
    items: [...items.values()],
  }, rest) };
}

async function readProjectTasks({ key }) {
  const parsed = parseKey(key);
  if (parsed.kind !== 'project') fail('INVALID_PARAMS');
  const [observed, history] = await Promise.allSettled([
    parsed.deviceId === 'local' && typeof cindy.observe?.projectTasks === 'function'
      ? cindy.observe.projectTasks({ project: parsed.ref }).then(result => {
        if (!Array.isArray(result?.tasks)) fail('HOST_NOT_READY');
        return result.tasks;
      }) : [],
    listDeviceSessions(parsed.deviceId, parsed.ref),
  ]);
  const tasks = new Map();
  for (const task of observed.value ?? []) {
    if (!isRef(task?.id) || tasks.has(task.id)) continue;
    tasks.set(task.id, {
      id: task.id,
      title: typeof task.title === 'string' ? task.title : '',
      archived: task.archived === true,
      status: ['running', 'awaiting', 'error', 'done', 'idle'].includes(task.status) ? task.status : 'idle',
      openable: true,
    });
  }
  for (const session of history.value?.sessions ?? []) {
    if (!projectSession(session)) continue;
    const id = sessionRefOf(session.id, parsed.deviceId);
    if (!isRef(id) || tasks.has(id)) continue;
    tasks.set(id, {
      id,
      title: typeof session.title === 'string' ? session.title : '',
      archived: session.status === 'archived',
      status: 'idle',
      openable: canOpenSession(),
    });
  }
  const failure = history.reason ?? observed.reason;
  const result = [...tasks.values()];
  const denied = !canReuse(failure?.code);
  const partial = !denied && (!history.value?.complete || observed.status === 'rejected');
  if (!partial) {
    await saveSnapshot(snapshot => {
      const tracked = !snapshot.directory || snapshot.directory.projects.some(project => project.key === key);
      const tasks = snapshot.tasks.filter(([savedKey]) => savedKey !== key);
      if (!denied && tracked) tasks.unshift([key, result]);
      return { ...snapshot, tasks };
    });
  }
  if (!tasks.size && failure) throw failure;
  return { tasks: result, partial };
}


async function openSession({ sessionId, deviceId }) {
  if (!isRef(sessionId) || sessionId.includes('::')) fail('INVALID_PARAMS');
  if (deviceId !== undefined && !isRef(deviceId)) fail('INVALID_PARAMS');
  if (!canOpenSession()) fail('OPEN_UNAVAILABLE');
  const result = await cindy.observe.openSession({
    sessionId,
    ...(deviceId && deviceId !== 'local' ? { deviceId } : {}),
  });
  if (result?.opened !== true) fail('TARGET_UNAVAILABLE');
  return { opened: true };
}

async function openTask({ taskId }) {
  if (!isRef(taskId)) fail('INVALID_PARAMS');
  if (taskId.includes('::')) fail('REMOTE_OPEN_UNAVAILABLE');
  if (typeof cindy.observe?.openTask !== 'function') fail('UNSUPPORTED_CAPABILITY');
  const result = await cindy.observe.openTask({ taskId });
  if (result?.opened !== true) fail('HOST_NOT_READY');
  return { opened: true };
}

// All views share one writer. Compare revisions after entering the queue so an
// older view cannot overwrite the latest grouping, even after a brain restart.
let writes = Promise.resolve();
function queueWrite(run) {
  const write = writes.then(run);
  writes = write.catch(() => {});
  return write;
}

let directoryRequest;
const tools = new Map([
  ['read_directory', ({ cached }) => cached === true ? readSnapshot()
    : (directoryRequest ??= readDirectory().finally(() => { directoryRequest = undefined; }))],
  ['save_grouping', args => queueWrite(() => saveGrouping(args))],
  ['read_project_tasks', readProjectTasks],
  ['open_project_task', openTask],
  ['open_session', openSession],
]);

const sidebarTitles = {
  "en": "Spaces",
  "zh-CN": "空间",
  "zh-TW": "空間",
  "ja": "スペース",
  "ko": "공간",
  "es": "Espacios",
  "fr": "Espaces",
  "de": "Bereiche",
  "pt-PT": "Espaços",
  "pt-BR": "Espaços",
  "zh-Hans-x-lzh": "空间",
  "zh-Hant-x-lzh": "空間"
};
let sidebarLocale;

async function updateSidebarTitle() {
  if (!cindy.ui?.hasConsumers('browse-groups')) return;
  try {
    if (sidebarLocale === undefined) {
      const result = await cindy.request({ kind: 'app-context' });
      sidebarLocale ??= result?.context?.uiLocale ?? result?.context?.locale ?? 'en';
    }
    await cindy.ui.updateContribution('browse-groups', () => ({
      title: Object.hasOwn(sidebarTitles, sidebarLocale) ? sidebarTitles[sidebarLocale] : sidebarTitles.en,
    }));
  } catch {}
}

cindy.onHostMessage(async message => {
  if (message.type === 'host-context-changed') {
    sidebarLocale = message.context?.uiLocale ?? message.context?.locale ?? 'en';
    void updateSidebarTitle();
    return;
  }
  if (message.type === 'ui-consumers') {
    void updateSidebarTitle();
    return;
  }
  if (message.type !== 'tool-call') return;
  const tool = tools.get(message.tool);
  if (!tool) return;
  let result;
  try {
    const data = await tool(message.args ?? {});
    result = { content: [{ type: 'text', text: 'OK' }], _meta: { projectGroups: data } };
  } catch (error) {
    result = { isError: true, content: [{ type: 'text', text: errorCode(error) }] };
  }
  await cindy.send({ type: 'tool-result', callId: message.callId, ok: true, result });
});

if (cindy.ui) void cindy.ping?.().catch(() => {});
