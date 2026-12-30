import { constants, chmodSync, cpSync, existsSync, fchmodSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, closeSync, readFileSync, readlinkSync, realpathSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';

let refreshJournalUnavailable = false;
const REFRESH_JOURNAL_EVENTS = new Set([
  'site-refresh.worker-spawn-error', 'site-refresh.worker-spawned',
  'site-refresh.worker-control-error', 'site-refresh.worker-wrapper-exit',
  'site-refresh.worker-error', 'site-refresh.worker-state',
]);
process.stderr.on('error', () => { refreshJournalUnavailable = true; });

export function writeRefreshJournal(event, fields = {}) {
  if (refreshJournalUnavailable) return;
  if (!REFRESH_JOURNAL_EVENTS.has(event)) return;
  const safe = { event };
  if (typeof fields.phase === 'string' && /^[a-z-]{1,32}$/.test(fields.phase)) safe.phase = fields.phase;
  if (['running', 'succeeded', 'failed', 'verification-failed', 'interrupted', 'unknown'].includes(fields.status)) safe.status = fields.status;
  if (Number.isSafeInteger(fields.pid) && fields.pid > 0) safe.pid = fields.pid;
  if (Number.isInteger(fields.code) && fields.code >= 0 && fields.code <= 255) safe.code = fields.code;
  if (['EACCES', 'EEXIST', 'EINVAL', 'EIO', 'ENOENT', 'ENOSPC', 'EPERM', 'ETIMEDOUT', 'WORKER_CONTROL_ERROR']
    .includes(fields.errorCode)) safe.errorCode = fields.errorCode;
  if (typeof fields.signal === 'string' && /^SIG[A-Z0-9]{1,12}$/.test(fields.signal)) safe.signal = fields.signal;
  try { process.stderr.write(`${JSON.stringify(safe)}\n`); } catch { refreshJournalUnavailable = true; }
}

export const MESSAGES = {
  failed: 'Сборка не удалась. Действующий сайт не менялся.',
  interrupted: 'Сборка прервана. Действующий сайт не менялся.',
  notPrepared:
    'Обновление сайта на этом стенде ещё не подготовлено: нет постоянного дерева сборки или адреса проверки. Зависимости заново не ставятся.',
  verificationFailed:
    'Новый релиз не прошёл проверку после переключения. Это не успех и не автоматический откат.',
  switchIncomplete:
    'Переключение началось, проверка не завершилась. Это не успех и не автоматический откат.',
  succeeded: 'Сайт обновлён. Опубликован весь снимок CMS, не только открытый семинар.',
  restored: 'Возвращён предыдущий релиз. Автоматического отката при ошибке сборки нет: это отдельное действие.',
  restoreMissing: 'Предыдущий релиз не записан, возвращать нечего.',
  restoreUnreadable: 'У предыдущего релиза нет объявления commit и snapshotId, возвращать его нельзя.',
  corrupt:
    'Запись состояния повреждена и не считается успехом. Проверьте, какой релиз раздаётся, прежде чем запускать обновление снова.',
  restoreVerifyFailed:
    'Возврат переключил релиз, проверка после этого не прошла. Это не автоматический откат.',
  busy: 'Обновление уже выполняется.',
  publicationBusy: 'Публикация сайта на хосте ещё не завершена. Повторите после её завершения.',
  forbidden: 'Недостаточно прав для обновления сайта.',
  idle: 'Сайт ещё не обновлялся этой кнопкой.',
};

const SECRET = /(Bearer\s+)\S+|((?:CMS_TOKEN|STRAPI_API_TOKEN|CONTENT_ADMIN_PASSWORD|JWT_SECRET)=)([^\s]+)/gi;

export function redact(value) {
  return String(value ?? '').replace(SECRET, (match, bearer, named) => (bearer ? 'Bearer [скрыто]' : `${named}[скрыто]`));
}

export function mayRefresh(roleCodes) {
  return (roleCodes || []).some((code) => code === 'content-admin' || code === 'strapi-super-admin' || code === 'strapi-editor');
}

export function mayRestoreRefresh(roleCodes) {
  return (roleCodes || []).some((code) => code === 'content-admin' || code === 'strapi-super-admin');
}

function editorDetail(record) {
  if (record.failureKind === 'cms-unavailable') {
    return `Не удалось получить данные CMS на этапе ${record.phase === 'build' ? 'сборки' : 'съёма опубликованных записей'}. Проверьте доступность CMS и повторите обновление.`;
  }
  if (record.failureKind === 'unknown' && ['capture', 'build'].includes(record.phase)) {
    return `Не удалось выполнить этап ${record.phase === 'build' ? 'сборки сайта' : 'съёма опубликованных записей'}. Обратитесь к администратору сайта.`;
  }
  if (record.status === 'failed' && ['capture', 'build'].includes(record.phase)
      && typeof record.unlinkedOccurrenceId === 'string' && /^[1-9][0-9]{0,15}$/.test(record.unlinkedOccurrenceId)
      && Number.isSafeInteger(Number(record.unlinkedOccurrenceId))) {
    return `Для проведения №${record.unlinkedOccurrenceId} не найдена связь с опубликованным семинаром. Обратитесь к администратору сайта и сообщите номер проведения.`;
  }
  if (record.status === 'verification-failed' && typeof record.detail === 'string'
      && /^HTTP [1-5][0-9]{2}$/.test(record.detail)) return record.detail;
  if (!record.detail && !record.unlinkedOccurrenceId) return null;
  if (record.phase === 'capture') {
    return 'Не удалось проверить опубликованные записи. Обратитесь к администратору сайта.';
  }
  return 'Обратитесь к администратору сайта.';
}

const DIAGNOSTIC_TYPES = {
  articles: ['Статья', 'api::article.article'],
  seminars: ['Семинар', 'api::seminar.seminar'],
  schedule: ['Проведение', 'api::schedule-entry.schedule-entry'],
  programs: ['Программа', 'api::course-group.course-group'],
  teachers: ['Преподаватель', 'api::teacher.teacher'],
  institutes: ['Институт', 'api::institute.institute'],
  static_pages: ['Страница', 'api::page.page'],
};

const DIAGNOSTIC_FIELDS = {
  articles: { slug: 'адрес (slug)', title: 'заголовок', body: 'текст статьи', page_title: 'SEO-заголовок', page_description: 'SEO-описание' },
  seminars: { slug: 'адрес (slug)', name: 'название', program: 'программа' },
  schedule: { price: 'цена', startTime: 'время начала', duration: 'продолжительность' },
  programs: { slug: 'адрес (slug)', name: 'название', institute: 'институт' },
  teachers: { slug: 'адрес (slug)', name: 'имя преподавателя', institute: 'институт' },
  institutes: { slug: 'адрес (slug)', name: 'название' },
  static_pages: { slug: 'адрес страницы', center_phone: 'телефон организации', manager_phone: 'телефон менеджера', student_document_form_url: 'ссылка на форму документов' },
};

function editorDiagnostics(record) {
  const source = record.diagnostics;
  if (!source || source.version !== 1 || !Number.isSafeInteger(source.total) || source.total < 1
      || !Array.isArray(source.entries) || source.entries.length > 20) return null;
  const rules = {
    'broken-relation': ['Не найдена связанная запись', 'Проверьте связь и выберите существующую запись; если запись должна оставаться скрытой, снимите её с публикации.'],
    'duplicate-identifier': ['Повторяется идентификатор записи', 'Обратитесь к администратору сайта для устранения дублирования записи.'],
    'slug-not-url-safe': ['Адрес записи содержит недопустимые символы', 'Исправьте адрес (slug), используя латинские буквы, цифры, точку, дефис или подчёркивание.'],
    'invalid-value': ['Недопустимое значение', 'Обратитесь к администратору сайта для проверки записи.'],
    'required-field-empty': ['Не заполнено обязательное поле', 'Обратитесь к администратору сайта для проверки записи.'],
    'historical-exception-invalid': ['Некорректная запись реестра исключений', 'Обратитесь к администратору сайта.'],
  };
  const entries = source.entries.flatMap((entry) => {
    if (!entry || typeof entry.rule !== 'string' || !Object.hasOwn(rules, entry.rule)) return [];
    const type = typeof entry.type === 'string' && Object.hasOwn(DIAGNOSTIC_TYPES, entry.type)
      ? DIAGNOSTIC_TYPES[entry.type] : undefined;
    let [reason, genericAction] = rules[entry.rule];
    const fields = typeof entry.type === 'string' && Object.hasOwn(DIAGNOSTIC_FIELDS, entry.type)
      ? DIAGNOSTIC_FIELDS[entry.type] : undefined;
    const fieldLabel = typeof entry.field === 'string' && fields && Object.hasOwn(fields, entry.field)
      ? fields[entry.field] : undefined;
    if (entry.rule === 'broken-relation' && entry.type === 'schedule') {
      reason = 'Нет связи с опубликованным семинаром';
    } else if (entry.rule === 'invalid-value' && entry.type === 'schedule' && entry.field === 'price') {
      reason = 'Цена проведения указана неверно';
    } else if (entry.rule === 'invalid-value' && entry.type === 'static_pages' && entry.field === 'student_document_form_url') {
      reason = 'Недопустимое значение поля «ссылка на форму документов»';
      genericAction = 'Укажите действительную ссылку на форму документов и повторите обновление.';
    } else if (entry.rule === 'duplicate-identifier' && entry.field === 'slug') {
      reason = 'Адрес (slug) совпадает с другой записью';
      genericAction = 'Измените адрес (slug), чтобы он был уникальным, и повторите обновление.';
    } else if (entry.rule === 'duplicate-identifier' && entry.field === 'documentId') {
      reason = 'Идентификатор записи встречается более одного раза';
      genericAction = 'Обратитесь к администратору сайта для устранения дублирования записи.';
    } else if (entry.rule === 'invalid-value' && fieldLabel) {
      reason = `Недопустимое значение поля «${fieldLabel}»`;
      genericAction = `Исправьте поле «${fieldLabel}» и повторите обновление.`;
    } else if (entry.rule === 'required-field-empty' && fieldLabel) {
      reason = `Не заполнено обязательное поле «${fieldLabel}»`;
      genericAction = `Заполните поле «${fieldLabel}» и повторите обновление.`;
    } else if (entry.rule === 'required-field-empty' || entry.rule === 'invalid-value') {
      genericAction = 'Обратитесь к администратору сайта для проверки записи.';
    }
    const labelId = typeof entry.recordId === 'string' && /^[A-Za-z0-9._~-]{1,80}$/.test(entry.recordId)
      ? entry.recordId : 'без номера';
    const label = `${type?.[0] ?? 'Запись'} ${labelId}`;
    let action = genericAction;
    if (entry.rule === 'broken-relation' && entry.type === 'schedule') {
      action = 'Если связанный семинар есть, опубликуйте его. Если семинар удалён или связь потеряна, снимите проведение с публикации. При необходимости создайте новое проведение из карточки существующего семинара.';
    } else if (entry.rule === 'invalid-value' && entry.type === 'schedule' && entry.field === 'price') {
      action = 'Укажите допустимую цену и проверьте признак бесплатного участия.';
    }
    const validDocumentId = type && typeof entry.documentId === 'string'
      && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(entry.documentId);
    return [{ label, reason, action, href: validDocumentId
      ? `/content-manager/collection-types/${type[1]}/${encodeURIComponent(entry.documentId)}` : null }];
  });
  return { total: source.total, truncated: source.truncated === true || source.total > entries.length, entries };
}

export function publicView(record) {
  if (!record) return { status: 'idle', message: MESSAGES.idle };
  return {
    status: record.status,
    message: record.message,
    phase: record.phase || null,
    startedAt: record.startedAt || null,
    finishedAt: record.finishedAt || null,
    releaseId: record.releaseId || null,
    commit: typeof record.commit === 'string' && /^[0-9a-f]{40}$/.test(record.commit) ? record.commit : null,
    previousReleaseId: record.previousReleaseId || null,
    siteUrl: record.siteUrl || null,
    detail: editorDetail(record),
    diagnostics: editorDiagnostics(record),
    cleanupPending: record.cleanupPending === true ? true : null,
    buildArtifactsCleanupPending: record.buildArtifactsCleanupPending === true ? true : null,
  };
}

export function reconcile(record, pidAlive) {
  if (!record || record.status !== 'running') return record || null;
  if (!Number.isInteger(record.pid) || record.pid <= 0 || pidAlive(record.pid)) return record;
  const switched = record.phase === 'switching' || record.phase === 'verifying' || record.switched === true;
  return {
    ...record,
    status: switched ? 'verification-failed' : 'interrupted',
    message: switched ? MESSAGES.switchIncomplete : MESSAGES.interrupted,
    finishedAt: new Date().toISOString(),
  };
}

export function refreshStatePath(env = {}) {
  if (env.IKPK_REFRESH_STATE) return env.IKPK_REFRESH_STATE;
  const root = env.IKPK_WEB_ROOT || '/var/www/ikpk';
  return join(root, 'shared', 'site-refresh', 'state.json');
}

export function publicationLockPath(env = {}) {
  const root = env.IKPK_WEB_ROOT || '/var/www/ikpk';
  if (!isAbsolute(root) || normalize(root) !== root) throw new Error('site root is invalid');
  return join(root, '.publication.lock');
}

/** Hold the existing host lock inode while an async CMS writer runs. */
export function openPublicationLock(path) {
  let before;
  try { before = lstatSync(path); }
  catch (error) { throw new Error('shared publication lock is unavailable', { cause: error }); }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || (before.mode & 0o777) !== 0o600
      || (uid !== null && before.uid !== uid)) throw new Error('shared publication lock has unsafe owner or permissions');
  const fd = openSync(path, constants.O_RDWR | (constants.O_NOFOLLOW || 0));
  try {
    const opened = fstatSync(fd);
    const named = lstatSync(path);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino
        || opened.dev !== named.dev || opened.ino !== named.ino || (opened.mode & 0o777) !== 0o600
        || (uid !== null && opened.uid !== uid)) throw new Error('shared publication lock changed or has unsafe owner or permissions');
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function validatePublicationLock(path, fd) {
  let opened;
  let named;
  try { opened = fstatSync(fd); named = lstatSync(path); }
  catch (error) { throw new Error('shared publication lock changed or is unavailable', { cause: error }); }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== named.dev || opened.ino !== named.ino
      || (opened.mode & 0o777) !== 0o600 || (uid !== null && opened.uid !== uid)
      || !named.isFile() || named.isSymbolicLink() || named.nlink !== 1 || (named.mode & 0o777) !== 0o600
      || (uid !== null && named.uid !== uid)) throw new Error('shared publication lock changed or has unsafe owner or permissions');
}

/** @param {{ wait?: boolean, path?: string }} [options] */
export function acquirePublicationLock(fd, options = {}) {
  const { wait = false, path } = options;
  const program = 'import fcntl, os, sys\ntry:\n fcntl.flock(3, fcntl.LOCK_EX | (0 if sys.argv[1] == "wait" else fcntl.LOCK_NB))\nexcept BlockingIOError:\n sys.exit(73)\n';
  const result = spawnSync('python3', ['-c', program, wait ? 'wait' : 'nowait'], {
    stdio: ['ignore', 'ignore', 'pipe', fd], encoding: 'utf8',
  });
  if (result.error) throw new Error('shared publication lock helper is unavailable', { cause: result.error });
  if (result.status === 73) return false;
  if (result.status !== 0) throw new Error('shared publication lock could not be acquired');
  if (path) validatePublicationLock(path, fd);
  return true;
}

export async function withPublicationLock(path, action, options = {}) {
  const fd = openPublicationLock(path);
  try {
    if (!acquirePublicationLock(fd, { ...options, path })) {
      const error = new Error('another publisher holds the destination lock');
      error.code = 'LOCK_BUSY';
      throw error;
    }
    return await action(fd);
  } finally { closeSync(fd); }
}

/** Host publications write a root-owned marker before staging and clear it only
 * after verification and release cleanup. Any unreadable or malformed marker
 * blocks CMS publication and Restore. */
export function hostPublicationStatus(marker = '/var/lib/ikpk-rehearsal/site-publication/host-publication.json') {
  try {
    const directory = lstatSync(dirname(marker));
    const mode = directory.mode & 0o777;
    const groups = new Set([process.getgid(), ...process.getgroups()]);
    if (!directory.isDirectory() || directory.uid !== 0 || mode !== 0o750 || !groups.has(directory.gid)) {
      return { status: 'unknown' };
    }
    const info = lstatSync(marker);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.uid !== 0
        || (info.mode & 0o777) !== 0o640 || !groups.has(info.gid)) return { status: 'unknown' };
    const value = JSON.parse(readFileSync(marker, 'utf8'));
    if (!value || value.version !== 1 || typeof value.operationId !== 'string'
        || typeof value.profile !== 'string' || !['active', 'cleanup-pending'].includes(value.phase)) {
      return { status: 'unknown' };
    }
    return value;
  } catch (error) {
    return error?.code === 'ENOENT' && error.path === marker ? null : { status: 'unknown' };
  }
}

export function writeJsonAtomic(path, record) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${basename(path)}.${process.pid}.tmp`);
  const fd = openSync(tmp, 'w', 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, `${JSON.stringify(record)}\n`);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    unlinkSync(tmp);
    throw error;
  }
  closeSync(fd);
  renameSync(tmp, path);
  const dirFd = openSync(dir, 'r');
  try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
}

// Resolve only a direct child of the configured releases directory. State may
// contain the absolute pointer written by the paired deploy or a relative one.
export function normalizeReleaseTarget(target, webRoot, requireDirectory = false) {
  if (typeof target !== 'string') throw new Error('release target is invalid');
  let id;
  if (target.startsWith('releases/')) {
    id = target.slice('releases/'.length);
  } else {
    if (!webRoot || !isAbsolute(webRoot) || normalize(webRoot) !== webRoot) throw new Error('release root is invalid');
    const prefix = `${join(webRoot, 'releases')}/`;
    if (!target.startsWith(prefix)) throw new Error('release target is invalid');
    id = target.slice(prefix.length);
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) || id.includes('..')) throw new Error('release target is invalid');
  if (requireDirectory) {
    if (!webRoot || !isAbsolute(webRoot) || normalize(webRoot) !== webRoot) throw new Error('release root is invalid');
    const releases = join(webRoot, 'releases');
    const release = join(releases, id);
    try {
      const baseInfo = lstatSync(releases);
      const info = lstatSync(release);
      if (!baseInfo.isDirectory() || baseInfo.isSymbolicLink() || !info.isDirectory() || info.isSymbolicLink()
          || realpathSync(release) !== join(realpathSync(releases), id)) throw new Error('unsafe target');
    } catch { throw new Error('release target is invalid or unsafe'); }
  }
  return `releases/${id}`;
}

function validRefreshState(record, webRoot) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  if (['cleanupPending', 'buildArtifactsCleanupPending'].some(key =>
    record[key] !== undefined && typeof record[key] !== 'boolean')) return false;
  const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) && !value.includes('..');
  if (record.releaseId != null && !id(record.releaseId)) return false;
  if (record.previousReleaseId != null) {
    try { normalizeReleaseTarget(record.previousReleaseId, webRoot); } catch { return false; }
  }
  const phases = {
    running: ['starting', 'capture', 'build', 'switching', 'verifying'],
    failed: [undefined, 'prepare', 'capture', 'build', 'switching'],
    interrupted: [undefined, 'starting', 'prepare', 'capture', 'build'],
    succeeded: [undefined, 'done'],
    'verification-failed': [undefined, 'verifying'],
    idle: [undefined],
  };
  if (!Object.hasOwn(phases, record.status) || !phases[record.status].includes(record.phase)) return false;
  if (record.status === 'idle') return record.switched === undefined || record.switched === false;
  if (typeof record.switched !== 'boolean') return false;
  if (record.status === 'running') {
    if (!Number.isSafeInteger(record.pid) || record.pid <= 0) return false;
    if ((record.phase === 'verifying') !== record.switched) return false;
  }
  if (['failed', 'interrupted'].includes(record.status) && record.switched) return false;
  if (['succeeded', 'verification-failed'].includes(record.status) && (!record.switched || !id(record.releaseId))) return false;
  return true;
}

export function readStateFile(path, webRoot = process.env.IKPK_WEB_ROOT) {
  try {
    const record = JSON.parse(readFileSync(path, 'utf8'));
    if (!validRefreshState(record, webRoot)) throw new Error('invalid state');
    const normalized = record.previousReleaseId == null ? record : { ...record, previousReleaseId: normalizeReleaseTarget(record.previousReleaseId, webRoot) };
    return { readable: true, missing: false, record: normalized };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      try { lstatSync(path); }
      catch (probe) { if (probe?.code === 'ENOENT') return { readable: true, missing: true, record: null }; }
    }
    return { readable: false, missing: false, record: null };
  }
}

export function tryLock(lockPath, pid, token = null) {
  try {
    const fd = openSync(lockPath, 'wx');
    try {
      writeFileSync(fd, token ? `${pid}\n${token}\n` : `${pid}\n`);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (error) {
    if (error && error.code === 'EEXIST') return false;
    throw error;
  }
}

function parseLock(value) {
  const match = /^(\d+)\n(?:([a-f0-9]{32})\n)?$/.exec(String(value));
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? { pid, token: match[2] || null } : null;
}

function parseLockPid(value) {
  return parseLock(value)?.pid ?? null;
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

export function lockPid(lockPath) {
  try {
    return parseLockPid(readFileSync(lockPath, 'utf8'));
  } catch {
    return null;
  }
}

export function ownsLock(lockPath, pid, token) {
  try {
    const owner = parseLock(readFileSync(lockPath, 'utf8'));
    return owner?.pid === pid && owner.token === token;
  } catch { return false; }
}

/** Permission and probe errors other than ESRCH are ambiguous, so treat the PID as busy. */
export function isPidAlive(pid, kill = process.kill) {
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

/** Rewrite only the lock inode and PID still owned by the controller. */
export function transferLock(lockPath, fromPid, toPid, token = null) {
  if (!Number.isInteger(fromPid) || fromPid <= 0 || !Number.isInteger(toPid) || toPid <= 0) return false;
  let fd;
  try {
    fd = openSync(lockPath, 'r+');
    const opened = fstatSync(fd);
    const owner = parseLock(readFileSync(fd, 'utf8'));
    if (!sameFile(opened, lstatSync(lockPath)) || owner?.pid !== fromPid || owner.token !== token) return false;
    ftruncateSync(fd, 0);
    const content = Buffer.from(token ? `${toPid}\n${token}\n` : `${toPid}\n`);
    writeSync(fd, content, 0, content.length, 0);
    fsyncSync(fd);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Release only a lock whose PID still matches the caller's ownership. */
export function unlock(lockPath, expectedPid, token = null) {
  if (!Number.isInteger(expectedPid) || expectedPid <= 0) return false;
  let fd;
  try {
    fd = openSync(lockPath, 'r');
    const opened = fstatSync(fd);
    const owner = parseLock(readFileSync(fd, 'utf8'));
    if (!sameFile(opened, lstatSync(lockPath)) || owner?.pid !== expectedPid || owner.token !== token) return false;
    if (!sameFile(opened, lstatSync(lockPath))) return false;
    unlinkSync(lockPath);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Unknown, empty, or foreign lock ownership is retained for operator diagnosis. */
export function decideLock({ readable, record, lockPath, pidAlive }) {
  let exists;
  try { lstatSync(lockPath); exists = true; }
  catch (error) { if (error?.code !== 'ENOENT') return { releaseLock: false, record: { status: 'running', message: MESSAGES.busy } }; exists = false; }
  // Observation never mutates state or removes a lock. A lock whose owner died
  // is resolved explicitly by an operator, not by an asynchronous GET.
  if (exists) {
    return { releaseLock: false, record: record?.status === 'running' ? record : { status: 'running', message: MESSAGES.busy } };
  }
  if (!readable) return { releaseLock: false, record: { status: 'failed', message: MESSAGES.corrupt, switched: false } };
  // Interrupted or lost workers require explicit recovery; do not turn a stale
  // observation into permission for a new publication.
  return { releaseLock: false, record: record?.status === 'running' ? record : reconcile(record, pidAlive) };
}

export function workspaceReady(workspace) {
  if (!workspace) return false;
  const web = join(workspace, 'web');
  return (
    existsSync(join(web, 'node_modules', 'astro', 'package.json')) &&
    existsSync(join(web, 'node_modules', 'tsx', 'package.json'))
  );
}

function productionManagedCapture(env) {
  return env.INITIAL_PROD_PROFILE === '1' && Boolean(env.IKPK_WEB_ROOT)
    && existsSync(join(env.IKPK_WEB_ROOT, 'current', '.ikpk-managed-pdfs.json'));
}

export function refreshCaptureSource(env) {
  const stage = env.IKPK_CAPTURE_PROFILE === 'staging194';
  if (!stage && env.IKPK_CAPTURE_PROFILE) throw new Error('unsupported server capture profile');
  if (!stage && !productionManagedCapture(env)) return null;
  const profile = stage ? 'staging194' : 'production-static';
  const verifyUrl = stage ? 'https://194.226.99.10/release.json' : 'https://ikpk.su/release.json';
  const staticMedia = '/var/www/ikpk/current/media';
  const sourceSha = env.IKPK_INSTALLED_COMMIT;
  if (env.IKPK_VERIFY_URL !== verifyUrl || env.IKPK_MEDIA_CACHE !== staticMedia
      || !/^[0-9a-f]{40}$/.test(sourceSha ?? '')) {
    throw new Error(`${profile} server capture is not safely configured`);
  }
  if (stage) {
    const { IKPK_CAPTURE_DATABASE: database, IKPK_CAPTURE_MEDIA: media, IKPK_CAPTURE_ROOT: captureRoot } = env;
    if (!database || !media || !captureRoot) throw new Error('staging194 server capture is not safely configured');
    return { profile, sourceSha, verifyUrl, staticMedia, database, media, captureRoot, ciArgs: [] };
  }
  let ci;
  try {
    ci = JSON.parse(readFileSync(join(env.IKPK_BUILD_WORKSPACE, '.ikpk-rehearsal-ci.json'), 'utf8'));
  } catch {
    throw new Error('production server capture lacks CI provenance');
  }
  if (ci?.sourceSha !== sourceSha || ci.repository !== 'pgorbachev/ikpk' || ci.workflow !== 'Tests'
      || ci.ref !== 'refs/heads/main' || ci.event !== 'push'
      || ![ci.runId, ci.attempt].every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new Error('production server capture CI provenance does not match the installed source');
  }
  return {
    profile, sourceSha, verifyUrl, staticMedia,
    database: '/var/lib/ikpk-cms/trial/data/data.db',
    media: '/opt/ikpk-cms/shared/uploads',
    ciArgs: [String(ci.runId), String(ci.attempt)],
  };
}

/** Путь system unit: и дерево, и адрес проверки. Иначе сборка не стартует. */
export function refreshReady(env) {
  if (!workspaceReady(env?.IKPK_BUILD_WORKSPACE) || !env?.IKPK_VERIFY_URL) return false;
  if (env.IKPK_CAPTURE_PROFILE !== 'staging194' && !productionManagedCapture(env)) return true;
  return [
    'cms/scripts/capture-staging194.py',
    'scripts/lib/seal-staging193-capture.mjs',
    'scripts/lib/staging193-capture-bundle.mjs',
    'scripts/lib/server-capture-sqlite.mjs',
    'scripts/lib/private_document_files.py',
  ].every((path) => existsSync(join(env.IKPK_BUILD_WORKSPACE, path)));
}

export function reuseDerivatives(workspace, cacheDir) {
  const dest = join(workspace, 'web', 'public', 'media');
  if (!cacheDir || !existsSync(cacheDir)) return 'missing-cache';
  if (existsSync(dest) && readdirSync(dest).some((name) => name !== '.gitkeep')) return 'kept';
  mkdirSync(dest, { recursive: true });
  cpSync(cacheDir, dest, { recursive: true });
  return 'copied';
}

export function containedCommand(nodePath, workerPath) {
  return {
    command: 'systemd-run',
    args: [
      '--user',
      '--scope',
      '-p',
      'MemoryMax=550M',
      '-p',
      'MemorySwapMax=800M',
      '-p',
      'CPUWeight=20',
      '--',
      'nice',
      '-n',
      '15',
      nodePath,
      workerPath,
    ],
  };
}

export function plainCommand(nodePath, workerPath) {
  return { command: 'nice', args: ['-n', '15', nodePath, workerPath] };
}

export function userSessionAvailable(env) {
  return Boolean(env && env.XDG_RUNTIME_DIR && env.DBUS_SESSION_BUS_ADDRESS);
}

/**
 * systemd-run --user живёт только в пользовательской сессии. Служба CMS — system unit
 * и этих переменных не имеет: выбор по одному наличию бинарника такой worker не запускает.
 */
export function launchPlan({ env, systemdRun, nodePath, script }) {
  const session = Boolean(systemdRun) && userSessionAvailable(env);
  const base = session ? containedCommand(nodePath, '-e') : plainCommand(nodePath, '-e');
  return { command: base.command, args: [...base.args, script], session };
}

const CHILD_KEYS = [
  'PATH',
  'HOME',
  'LANG',
  'CMS_URL',
  'CMS_TOKEN',
  'STRAPI_URL',
  'STRAPI_API_TOKEN',
  'IKPK_BUILD_WORKSPACE',
  'IKPK_WEB_ROOT',
  'IKPK_MEDIA_CACHE',
  'IKPK_VERIFY_URL',
  'IKPK_VERIFY_HOST',
  'IKPK_REFRESH_STATE',
  'IKPK_INSTALLED_COMMIT',
  'INITIAL_PROD_PROFILE',
  'DEPLOY_MODE',
  'IKPK_CAPTURE_PROFILE',
  'IKPK_CAPTURE_DATABASE',
  'IKPK_CAPTURE_MEDIA',
  'IKPK_CAPTURE_ROOT',
  'PAYMENT_ROLE',
  'PAYMENT_ENDPOINT_PROD',
  'WEB_PAYMENT_CONFIRMATION_MAIL',
  'DEMO_FORMS',
  'CHAT_LOADER_SRC',
  'CHAT_OFFLINE_MESSAGE',
];

export function childEnvironment(source, { includeCmsCredentials = true } = {}) {
  const env = { NODE_OPTIONS: '--max-old-space-size=480' };
  const profileBuild = source.IKPK_CAPTURE_PROFILE === 'staging194' || source.INITIAL_PROD_PROFILE === '1';
  const profileBuildKeys = new Set(['DEPLOY_MODE', 'CHAT_OFFLINE_MESSAGE']);
  for (const key of CHILD_KEYS) {
    if (!profileBuild && profileBuildKeys.has(key)) continue;
    if (source.IKPK_CAPTURE_PROFILE !== 'staging194' &&
        ['IKPK_CAPTURE_DATABASE', 'IKPK_CAPTURE_MEDIA', 'IKPK_CAPTURE_ROOT'].includes(key)) continue;
    if (!includeCmsCredentials && ['CMS_URL', 'CMS_TOKEN', 'STRAPI_URL', 'STRAPI_API_TOKEN'].includes(key)) continue;
    if (source[key]) env[key] = source[key];
  }
  return env;
}

/** Окружение `npm run build`. Телеметрия Astro пишет в домашний каталог до проверки отключения. */
export function historicalRegistryEnvironment({ directory = '/etc/ikpk-cms/seminar-history', trustedUid = 0, required = true, requireCohort = false, sourceCommit = process.env.IKPK_INSTALLED_COMMIT, databasePath = process.env.IKPK_CAPTURE_DATABASE } = {}) {
  if (!isAbsolute(directory) || normalize(directory) !== directory) throw new Error('registry directory is not canonical');
  let dir = directory;
  while (true) {
    let info;
    try { info = lstatSync(dir); } catch (error) {
      if (!required && dir === directory && error?.code === 'ENOENT') return {};
      throw new Error('registry manifest directory is unavailable', { cause: error });
    }
    if (!info.isDirectory() || info.isSymbolicLink() || ![0, trustedUid].includes(info.uid) || (info.mode & 0o022)) throw new Error('registry directory ownership or mode is unsafe');
    const parent = dirname(dir); if (parent === dir) break; dir = parent;
  }
  const readTrusted = (file, optional = false) => {
    let info;
    try { info = lstatSync(file); } catch (error) {
      if (optional && error?.code === 'ENOENT') return null;
      throw new Error('registry manifest or file is unavailable', { cause: error });
    }
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.uid !== trustedUid || (info.mode & 0o022) || info.size > 8 * 1024 * 1024) throw new Error('registry file ownership or mode is unsafe');
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const current = fstatSync(fd);
      if (current.dev !== info.dev || current.ino !== info.ino || current.size !== info.size) throw new Error('registry file changed during open');
      return readFileSync(fd);
    } finally { closeSync(fd); }
  };
  const raw = readTrusted(join(directory, 'current.json'), !required);
  if (raw === null) return {};
  let manifest;
  try { manifest = JSON.parse(raw.toString('utf8')); } catch { throw new Error('registry manifest is malformed'); }
  if (!manifest || ![1, 2].includes(manifest.version) || !/^[a-f0-9]{64}$/.test(manifest.registrySha256 || '') ||
      !/^[a-f0-9]{64}$/.test(manifest.migrationPlanDigest || '') || !/^[a-f0-9]{64}$/.test(manifest.sourceDatabaseSha256 || '') ||
      !/^[a-f0-9]{40}$/.test(manifest.sourceCommit || '')) throw new Error('registry manifest identity is malformed');
  if (requireCohort || manifest.version === 2) {
    if (manifest.version !== 2 || typeof manifest.operationId !== 'string' ||
        !['candidateDatabaseSha256', 'receiptSha256', 'cmsArtifactSha256', 'cmsArtifactPayloadSha256', 'proofArtifactSha256'].every(key => /^[a-f0-9]{64}$/.test(manifest[key] || '')) ||
        typeof manifest.cmsPointer !== 'string' || !isAbsolute(manifest.cmsPointer) ||
        typeof manifest.cmsRelease !== 'string' || !isAbsolute(manifest.cmsRelease) ||
        !manifest.database || typeof manifest.database.path !== 'string' || !isAbsolute(manifest.database.path)) {
      throw new Error('registry has no sealed CMS/database cohort');
    }
    if (!lstatSync(manifest.cmsPointer).isSymbolicLink() || realpathSync(manifest.cmsPointer) !== manifest.cmsRelease ||
        realpathSync(manifest.database.path) !== manifest.database.path) throw new Error('registry CMS/database selection differs from the active cohort');
    const database = lstatSync(manifest.database.path);
    if (!database.isFile() || database.isSymbolicLink() || database.nlink !== 1 ||
        database.dev !== manifest.database.device || database.ino !== manifest.database.inode ||
        (sourceCommit !== undefined && sourceCommit !== manifest.sourceCommit) ||
        (databasePath !== undefined && realpathSync(databasePath) !== manifest.database.path)) {
      throw new Error('registry CMS/database identity differs from the active cohort');
    }
    if (requireCohort && !/^[a-f0-9]{40}$/.test(sourceCommit || '')) throw new Error('active CMS source identity is missing');
  }
  const file = join(directory, `registry-${manifest.registrySha256}.json`);
  const bytes = readTrusted(file);
  if (createHash('sha256').update(bytes).digest('hex') !== manifest.registrySha256) throw new Error('registry digest mismatch');
  try { if (!Array.isArray(JSON.parse(bytes.toString('utf8')))) throw new Error(); }
  catch { throw new Error('registry file is malformed'); }
  return { CONTENT_HISTORICAL_EXCEPTIONS_FILE: file, CONTENT_HISTORICAL_EXCEPTIONS_SHA256: manifest.registrySha256,
    IKPK_HISTORICAL_REGISTRY_MANIFEST_SHA256: createHash('sha256').update(raw).digest('hex') };
}

export function siteBuildEnv(workspace, staging194 = false, production = false, source = process.env, historicalRegistry = {}) {
  const env = {
    CONTENT_SNAPSHOT_DIR: join(workspace, 'web', '.snapshot'),
    NODE_OPTIONS: '--max-old-space-size=480',
    ASTRO_TELEMETRY_DISABLED: '1',
  };
  Object.assign(env, historicalRegistry);
  if (staging194) Object.assign(env, {
    DEMO_PROFILE: 'demo193',
    DEMO_SITE_URL: 'https://194.226.99.10',
    DEPLOY_MODE: 'stand',
    PAYMENT_ROLE: 'ci',
    DEMO_FORMS: 'stub',
    CHAT_LOADER_SRC: 'none',
    CHAT_OFFLINE_MESSAGE: 'absent',
  });
  if (production) {
    if (staging194 || source.INITIAL_PROD_PROFILE !== '1' || source.DEPLOY_MODE !== 'prod' ||
        source.PAYMENT_ROLE !== 'prod' || !source.PAYMENT_ENDPOINT_PROD ||
        (source.DEMO_FORMS && source.DEMO_FORMS !== 'stub') ||
        (source.CHAT_OFFLINE_MESSAGE && source.CHAT_OFFLINE_MESSAGE !== 'absent') || !source.CHAT_LOADER_SRC) {
      throw new Error('production site refresh requires the validated production build environment');
    }
    Object.assign(env, {
      INITIAL_PROD_PROFILE: '1',
      DEPLOY_MODE: source.DEPLOY_MODE,
      PAYMENT_ROLE: source.PAYMENT_ROLE,
      PAYMENT_ENDPOINT_PROD: source.PAYMENT_ENDPOINT_PROD,
      DEMO_FORMS: '',
      CHAT_LOADER_SRC: source.CHAT_LOADER_SRC,
      CHAT_OFFLINE_MESSAGE: '',
    });
  }
  return env;
}

export function switchCurrent(webRoot, releaseId, expectedPrevious = undefined) {
  if (!releaseId || releaseId.includes('/') || releaseId.includes('..')) {
    throw new Error('release-id');
  }
  const target = join(webRoot, 'releases', releaseId);
  const targetInfo = lstatSync(target);
  const releasesInfo = lstatSync(join(webRoot, 'releases'));
  if (!releasesInfo.isDirectory() || releasesInfo.isSymbolicLink()
      || !targetInfo.isDirectory() || targetInfo.isSymbolicLink()) throw new Error('release-not-directory');
  // The unmanaged restore path does not rebuild or restage the candidate.
  const paymentPage = join(target, 'oplata', 'index.html');
  if (existsSync(join(webRoot, '.payment-terms', releaseId)) ||
      (existsSync(paymentPage) && /data-payment-role="(?:prod|stand)"|data-terms-revision=/.test(readFileSync(paymentPage, 'utf8')))) {
    readPaymentTerms(join(webRoot, '.payment-terms', releaseId), target);
  }
  const link = join(webRoot, 'current');
  let previous = null;
  try {
    previous = readlinkSync(link);
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
  if (expectedPrevious !== undefined && previous !== expectedPrevious) throw new Error('current release changed before switch');
  const temp = join(webRoot, `.current-next-${releaseId}`);
  const targetText = join('releases', releaseId);
  let tempInfo;
  let orphan = false;
  try {
    tempInfo = lstatSync(temp);
    orphan = true;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (orphan) {
    if (expectedPrevious === undefined) throw new Error('orphan current pointer requires an exact previous target');
    normalizeReleaseTarget(expectedPrevious, webRoot, true);
    if (!tempInfo.isSymbolicLink() || tempInfo.nlink !== 1 || readlinkSync(temp) !== targetText) {
      throw new Error('orphan current pointer is not the exact expected release symlink');
    }
  } else {
    symlinkSync(targetText, temp);
    tempInfo = lstatSync(temp);
  }

  // The caller holds the shared publication flock. Recheck both the saved
  // source pointer and the exact temporary symlink inode before the atomic move.
  const beforeRename = lstatSync(temp);
  if (!sameFile(tempInfo, beforeRename) || !beforeRename.isSymbolicLink()
      || beforeRename.nlink !== 1 || readlinkSync(temp) !== targetText) {
    throw new Error('temporary current pointer changed before switch');
  }
  if (expectedPrevious !== undefined && readlinkSync(link) !== expectedPrevious) {
    throw new Error('current release changed before switch');
  }
  const privateRoot = join(webRoot, '.payment-terms');
  const fd = existsSync(privateRoot) ? openSync(privateRoot, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW) : undefined;
  try {
    if (fd !== undefined) acquirePublicationLock(fd, { wait: true });
    renameSync(temp, link);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return { previous };
}

export function releaseIdentity(body) {
  if (!body || typeof body !== 'object') return null;
  if (typeof body.commit !== 'string' || body.commit.length === 0) return null;
  if (typeof body.snapshotId !== 'string' || body.snapshotId.length === 0) return null;
  return { commit: body.commit, snapshotId: body.snapshotId };
}

export function identityFromReleaseDir(dir) {
  try {
    return releaseIdentity(JSON.parse(readFileSync(join(dir, 'release.json'), 'utf8')));
  } catch {
    return null;
  }
}

/**
 * Commit нового релиза — SHA доставленного дерева сборки.
 * Commit действующего сайта сюда не подставляется: дерево и раздача расходятся.
 */
export function installedCommit(_webRoot, envCommit) {
  if (typeof envCommit === 'string' && /^[0-9a-f]{40}$/.test(envCommit)) return envCommit;
  return null;
}

export function publishTree(distDir, webRoot, releaseId, identity, managed = false) {
  if (!releaseId || releaseId.includes('/') || releaseId.includes('..')) throw new Error('release-id');
  const declared = releaseIdentity(identity);
  if (!declared) throw new Error('release-identity');
  const releases = join(webRoot, managed ? '.cms-publication-candidates' : 'releases');
  if (!managed) mkdirSync(releases, { recursive: true });
  const releaseDir = join(releases, releaseId);
  if (managed) mkdirSync(releaseDir, { mode: 0o700 });
  cpSync(distDir, releaseDir, { recursive: true });
  writeFileSync(join(releaseDir, 'release.json'), `${JSON.stringify(declared, null, 2)}\n`);
  return releaseDir;
}

function readPaymentTerms(source, releaseDir) {
  if (![dirname(source), source].every(dir => lstatSync(dir).isDirectory())) {
    throw new Error('unsafe payment terms directory');
  }
  const bytes = path => {
    const st = lstatSync(path);
    if (!st.isFile() || st.nlink !== 1 || st.size > 10 * 1024 * 1024) throw new Error('unsafe payment terms file');
    return readFileSync(path, { flag: constants.O_RDONLY | constants.O_NOFOLLOW });
  };
  const manifest = bytes(join(source, 'manifest.json'));
  const offer = bytes(join(source, 'offer.pdf'));
  const privacy = bytes(join(source, 'privacy.txt'));
  const pages = bytes(join(source, 'pages.sha256'));
  const sha = data => createHash('sha256').update(data).digest('hex');
  const metadata = JSON.parse(manifest.toString());
  const paymentPage = bytes(join(releaseDir, 'oplata', 'index.html'));
  const policyPage = bytes(join(releaseDir, 'politika-konfidencialnosti', 'index.html'));
  const html = paymentPage.toString();
  const revisions = [...html.matchAll(/\bdata-terms-revision="([^"]*)"/g)];
  if (revisions.length !== 1 || revisions[0][1] !== sha(manifest) ||
      !pages.equals(Buffer.from(sha(sha(paymentPage) + sha(policyPage)))) ||
      manifest.length > 65536 || !manifest.equals(Buffer.from(JSON.stringify(metadata))) ||
      typeof metadata?.mailEnabled !== 'boolean' || metadata.privacyUrl !== '/politika-konfidencialnosti' ||
      ![metadata.offerText, metadata.consentText, metadata.offerLabel, metadata.privacyLabel, metadata.offerUrl]
        .every(value => typeof value === 'string' && value.trim()) ||
      !offer.subarray(0, 5).equals(Buffer.from('%PDF-')) || !privacy.toString().trim() ||
      offer.length + privacy.length > 7500000 ||
      metadata.offerSha256 !== sha(offer) || metadata.privacySha256 !== sha(privacy) ||
      !/^\/documents\/(?:site\/[a-f0-9]{64}|publichnaya-oferta-s-pechatyu)\.pdf$/.test(metadata.offerUrl) ||
      !offer.equals(bytes(join(releaseDir, metadata.offerUrl)))) {
    throw new Error('private payment terms do not match the candidate release');
  }
  return { manifest, offer, privacy, pages };
}

// The public release and this private sibling are selected by the same current pointer.
// Managed releases pass the private candidate to the privileged publisher for sealing.
export function stagePaymentTerms(web, webRoot, releaseId, releaseDir, managed) {
  if (!/^content-\d{1,20}$/.test(releaseId)) throw new Error('invalid payment terms release ID');
  const source = join(web, '.payment-terms', 'dist');
  const parent = join(webRoot, managed ? '.cms-publication-candidates' : '.payment-terms');
  const target = join(parent, managed ? releaseId + '.terms' : releaseId);
  const base = lstatSync(parent);
  // On unmanaged hosts the operator prepares .payment-terms as 2750 CMS:ikpk-payments.
  if (!base.isDirectory() || base.uid !== process.geteuid() || (base.mode & 0o7777) !== (managed ? 0o700 : 0o2750)) {
    throw new Error('private payment directory is not provisioned');
  }
  const { manifest, offer, privacy, pages } = readPaymentTerms(source, releaseDir);
  mkdirSync(target, { mode: 0o700 });
  for (const [name, data] of [['offer.pdf', offer], ['privacy.txt', privacy], ['pages.sha256', pages], ['manifest.json', manifest]]) {
    const file = join(target, name);
    writeFileSync(file, data, { mode: 0o600, flag: 'wx', flush: true });
    if (!managed) {
      if (lstatSync(file).gid !== base.gid) throw new Error('payment terms group inheritance failed');
      chmodSync(file, 0o640);
    }
  }
  if (!managed) chmodSync(target, 0o750);
  return target;
}

export function handoffManagedRelease(lockFd, request, spawn = spawnSync) {
  const result = spawn('/usr/local/sbin/ikpk-cms-publication', [], {
    stdio: ['pipe', 'pipe', 'pipe', lockFd],
    input: JSON.stringify(request), encoding: 'utf8', timeout: 50 * 60 * 1000,
  });
  if (result.error || result.status !== 0) {
    throw new Error(redact(result.stderr?.trim() || result.error?.message || 'Не удалось переключить релиз с опубликованными PDF.'));
  }
  return JSON.parse(result.stdout);
}

export async function verifyRelease({ url, expected, fetchImpl, host }) {
  const headers = host ? { Host: host } : {};
  const response = await fetchImpl(url, { headers, redirect: 'manual' });
  if (response.status !== 200) return { ok: false, detail: `HTTP ${response.status}` };
  const body = await response.json();
  const observed = releaseIdentity(body);
  if (!observed) return { ok: false, detail: 'объявление релиза не читается' };
  if (observed.commit !== expected?.commit || observed.snapshotId !== expected?.snapshotId) {
    return { ok: false, detail: 'идентичность релиза не совпала' };
  }
  return { ok: true, siteUrl: url };
}

function finish(deps, record) {
  deps.write(record);
  return record;
}

export function beginRefresh({ record, pidAlive, lockAcquired, ready, spawn, now }) {
  const current = reconcile(record, pidAlive);
  if (current?.status === 'running') return { body: publicView(current), persist: current, releaseLock: false };
  if (!lockAcquired) return { body: { status: 'running', message: MESSAGES.busy }, releaseLock: false };
  if (!ready) {
    const failed = { status: 'failed', message: MESSAGES.notPrepared, switched: false };
    return { body: failed, persist: failed, releaseLock: true };
  }
  const child = spawn();
  const running = {
    status: 'running',
    phase: 'capture',
    pid: child.pid,
    message: 'Обновление запущено. Закрытие вкладки его не отменяет.',
    startedAt: now(),
    switched: false,
  };
  return { body: publicView(running), persist: running, releaseLock: false };
}

export async function runRefresh(deps) {
  const startedAt = deps.now();
  if (!deps.workspaceReady()) {
    return finish(deps, {
      status: 'failed',
      phase: 'prepare',
      message: MESSAGES.notPrepared,
      startedAt,
      finishedAt: deps.now(),
      switched: false,
    });
  }
  deps.write({
    status: 'running',
    phase: 'capture',
    message: 'Снимается опубликованный снимок. Черновики в него не входят.',
    startedAt,
    pid: deps.pid,
    switched: false,
  });
  let captured;
  try {
    captured = await deps.capture();
  } catch (error) {
    captured = { ok: false, detail: redact(error?.message || 'ошибка съёма') };
  }
  if (!captured.ok) {
    return finish(deps, {
      status: 'failed',
      phase: 'capture',
      message: MESSAGES.failed,
      detail: redact(captured.detail),
      unlinkedOccurrenceId: captured.unlinkedOccurrenceId,
      diagnostics: captured.diagnostics,
      failureKind: captured.failureKind,
      startedAt,
      finishedAt: deps.now(),
      switched: false,
    });
  }
  const derivatives = deps.reuseDerivatives();
  deps.write({
    status: 'running',
    phase: 'build',
    message: 'Собирается и публикуется обновление сайта ...',
    startedAt,
    pid: deps.pid,
    derivatives,
    switched: false,
  });
  let built;
  try {
    built = await deps.build();
  } catch (error) {
    built = { ok: false, detail: redact(error?.message || 'ошибка сборки') };
  }
  if (!built.ok) {
    return finish(deps, {
      status: 'failed',
      phase: 'build',
      message: MESSAGES.failed,
      detail: redact(built.detail),
      unlinkedOccurrenceId: built.unlinkedOccurrenceId,
      diagnostics: built.diagnostics,
      failureKind: built.failureKind,
      startedAt,
      finishedAt: deps.now(),
      switched: false,
    });
  }
  if (!releaseIdentity(built.identity)) {
    return finish(deps, {
      status: 'failed',
      phase: 'build',
      message: MESSAGES.failed,
      detail: 'нет commit и snapshotId',
      startedAt,
      finishedAt: deps.now(),
      switched: false,
    });
  }
  if (!deps.canVerify()) {
    return finish(deps, {
      status: 'failed',
      phase: 'build',
      message: MESSAGES.failed,
      detail: 'проверка выложенного релиза не настроена',
      startedAt,
      finishedAt: deps.now(),
      switched: false,
    });
  }
  // Persist the exact old pointer before any switch so an interrupted worker
  // leaves an identifiable recovery target.
  const previousRaw = deps.readCurrent();
  const previous = normalizeReleaseTarget(previousRaw, deps.webRoot, Boolean(deps.webRoot));
  deps.write({
    status: 'running',
    phase: 'switching',
    previousReleaseId: previous,
    message: 'Сайт переключается.',
    startedAt,
    pid: deps.pid,
    releaseId: built.releaseId,
    switched: false,
  });
  if (deps.validateCandidate) {
    let checked;
    try {
      checked = deps.validateCandidate();
    } catch (error) {
      checked = { ok: false, detail: error.message };
    }
    if (!checked.ok) {
      return finish(deps, {
        status: 'failed',
        phase: 'build',
        message: MESSAGES.failed,
        detail: redact(checked.detail),
        startedAt,
        finishedAt: deps.now(),
        switched: false,
      });
    }
  }
  try {
    deps.switchRelease(built.releaseId, previousRaw);
  } catch (error) {
    // The switch outcome can be ambiguous. Retain durable intent and the lock
    // for inspection instead of overwriting the recovery target with failure.
    return { status: 'failed', message: MESSAGES.switchIncomplete,
      detail: redact(error.message), recoveryRequired: true };
  }
  deps.write({
    status: 'running',
    phase: 'verifying',
    releaseId: built.releaseId,
    commit: built.identity.commit,
    previousReleaseId: previous,
    startedAt,
    pid: deps.pid,
    switched: true,
    message: 'Проверяется выложенный релиз.',
  });
  const verified = await deps.verify(built.identity);
  if (!verified.ok) {
    return finish(deps, {
      status: 'verification-failed',
      phase: 'verifying',
      message: MESSAGES.verificationFailed,
      detail: redact(verified.detail),
      releaseId: built.releaseId,
      commit: built.identity.commit,
      previousReleaseId: previous,
      startedAt,
      finishedAt: deps.now(),
      switched: true,
      siteUrl: verified.siteUrl || null,
    });
  }
  return finish(deps, {
    status: 'succeeded',
    phase: 'done',
    message: MESSAGES.succeeded,
    releaseId: built.releaseId,
    commit: built.identity.commit,
    previousReleaseId: previous,
    siteUrl: verified.siteUrl || null,
    startedAt,
    finishedAt: deps.now(),
    switched: true,
  });
}

export async function runRestore(deps) {
  const current = deps.read();
  if (current?.status === 'running') {
    return { ...publicView(current), message: MESSAGES.busy };
  }
  const previous = current?.previousReleaseId;
  if (!previous || !previous.startsWith('releases/')) {
    return finish(deps, { status: 'failed', message: MESSAGES.restoreMissing, switched: false });
  }
  const releaseId = previous.slice('releases/'.length);
  const expected = deps.identityOf(releaseId);
  if (!expected) return finish(deps, { status: 'failed', message: MESSAGES.restoreUnreadable, switched: false });
  if (deps.installedCommit !== undefined && expected.commit !== deps.installedCommit) {
    return finish(deps, { status: 'failed', message: MESSAGES.restoreUnreadable,
      detail: 'предыдущий релиз собран другим исходным кодом CMS', switched: false });
  }
  let switched = false;
  try {
    deps.switchRelease(releaseId);
    switched = true;
    const verified = await deps.verify(expected);
    if (!verified.ok) {
      return finish(deps, {
        status: 'verification-failed',
        phase: 'verifying',
        message: MESSAGES.restoreVerifyFailed,
        detail: redact(verified.detail),
        releaseId,
        commit: expected.commit,
        finishedAt: new Date().toISOString(),
        switched: true,
      });
    }
    return finish(deps, {
      status: 'succeeded',
      message: MESSAGES.restored,
      releaseId,
      commit: expected.commit,
      finishedAt: new Date().toISOString(),
      siteUrl: verified.siteUrl || null,
      switched: true,
    });
  } catch (error) {
    if (!switched) throw error;
    return finish(deps, {
      status: 'verification-failed',
      phase: 'verifying',
      message: MESSAGES.restoreVerifyFailed,
      detail: redact(error && error.message),
      releaseId,
      commit: expected.commit,
      finishedAt: new Date().toISOString(),
      switched: true,
    });
  }
}

/**
 * Lock и запись running живут в одном try/finally. Отказ записи снимает lock.
 * Исключение проверки после смены ссылки — ошибка проверки, не «сайт не менялся».
 */
export async function runRestoreTransaction({ pid, current, readCurrent, readCurrentTarget, webRoot, write, switchRelease, identityOf, verify,
  installedCommit }) {
  let switched = false;
  let switchedReleaseId = null;
  try {
    if (readCurrent) {
      try { current = readCurrent(); }
      catch { return { status: 'failed', message: MESSAGES.corrupt, switched: false }; }
    }
    if (current?.status === 'running') return publicView({ ...current, message: MESSAGES.busy });
    let expectedCurrent;
    if (readCurrentTarget) {
      try {
        expectedCurrent = readCurrentTarget();
        if (!current?.releaseId || normalizeReleaseTarget(expectedCurrent, webRoot, true) !== `releases/${current.releaseId}`)
          return { status: 'failed', message: MESSAGES.restoreUnreadable, switched: false };
      } catch { return { status: 'failed', message: MESSAGES.restoreUnreadable, switched: false }; }
    }
    if (current?.status === 'verification-failed') {
      const previous = current.previousReleaseId;
      if (!previous || !previous.startsWith('releases/')) return { status: 'failed', message: MESSAGES.restoreMissing, switched: false };
      const identity = identityOf(previous.slice('releases/'.length));
      if (!identity || (installedCommit !== undefined && identity.commit !== installedCommit))
        return { status: 'failed', message: MESSAGES.restoreUnreadable, switched: false };
    }
    write({
      status: 'running',
      phase: 'switching',
      pid,
      message: 'Возвращается предыдущий релиз.',
      startedAt: new Date().toISOString(),
      switched: false,
      releaseId: current?.releaseId || null,
      previousReleaseId: current?.previousReleaseId || null,
    });
    return await runRestore({
      read: () => current,
      write: record => write(!switched && current?.status === 'verification-failed' && record?.status === 'failed' ? current : record),
      switchRelease: (releaseId) => {
        const result = switchRelease(releaseId, expectedCurrent);
        switched = true;
        switchedReleaseId = releaseId;
        return result;
      },
      identityOf,
      installedCommit,
      verify,
    });
  } catch (error) {
    const failed = switched
      ? {
          status: 'verification-failed',
          phase: 'verifying',
          message: MESSAGES.restoreVerifyFailed,
          detail: redact(error && error.message),
          releaseId: switchedReleaseId,
          switched: true,
        }
      : {
          status: 'failed',
          message: MESSAGES.failed,
          detail: redact(error && error.message),
          switched: false,
        };
    try {
      write(!switched && current?.status === 'verification-failed' ? current : failed);
    } catch {
      // Запись недоступна. Lock снимается ниже, иначе живой pid службы останется навсегда.
    }
    return failed;
  }
}

/** Legacy lock wrapper retained for callers that explicitly provide a lock. */
export async function runLockedRestore(options) {
  if (!tryLock(options.lock, options.pid)) return { status: 'running', message: MESSAGES.busy };
  try { return await runRestoreTransaction(options); }
  finally { unlock(options.lock, options.pid); }
}
