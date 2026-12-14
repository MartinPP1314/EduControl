const express = require('express');
const session = require('express-session');
const sqlite3 = require('sqlite3').verbose();
const bcrypt = require('bcryptjs');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const { createSupabasePool } = require('./database-pool');
const { reconcileAttendanceAlerts } = require('./attendance-alerts');
const { REPORT_TYPES, buildReport } = require('./report-data');
const { generateExcel, generatePdf, reportFilename } = require('./report-exporters');
const {
  getGuardianAlerts,
  getGuardianAttendanceRows,
  getGuardianStudent,
  getGuardianStudentCourses,
  getGuardianStudents,
  summarizeGuardianAttendance
} = require('./guardian-data');
const { migratePostgresUserRoleConstraint, migrateSqliteUserRoleConstraint } = require('./schema-migrations');
const { SyncError, applyOperation, createToken, hashToken, pullChanges } = require('./sync-api');
const QRCode = require('qrcode');
const {
  StudentQrError,
  createStudentQrCode,
  createStudentQrToken,
  hashStudentQrToken,
  resolveStudentQr
} = require('./student-qr');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;
const transactionContext = new AsyncLocalStorage();
const usesSupabase = Boolean(process.env.DATABASE_URL);
const runsInCloudContainer = process.env.EDUCONTROL_CLOUD_CONTAINER === 'true';
if (runsInCloudContainer && (!usesSupabase || !process.env.SESSION_SECRET)) {
  throw new Error('El contenedor requiere DATABASE_URL y SESSION_SECRET.');
}
const pool = usesSupabase
  ? createSupabasePool()
  : null;
const sqlitePath = process.env.SQLITE_PATH || path.join(__dirname, 'data', 'educontrol.db');
let db = null;

if (!usesSupabase) {
  fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
  db = new sqlite3.Database(sqlitePath);
}

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
if (runsInCloudContainer) {
  app.set('trust proxy', 1);
  app.get('/healthz', (_req, res) => res.sendStatus(204));
}
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use(session({
  secret: process.env.SESSION_SECRET || 'educontrol-secret-key',
  resave: false,
  saveUninitialized: false,
  ...(runsInCloudContainer && {
    store: new (require('connect-pg-simple')(session))({
      pool,
      tableName: 'web_sessions',
      createTableIfMissing: true
    })
  }),
  cookie: { maxAge: 1000 * 60 * 60 * 12, secure: runsInCloudContainer }
}));

const statuses = ['Presente', 'Ausente', 'Atrasado', 'Justificado'];
const alertStatuses = ['pendiente', 'revisada', 'resuelta'];

function validateRut(rut) {
  const cleanRut = String(rut || '').trim().toUpperCase();
  if (!cleanRut || !/^[0-9]{7,8}[0-9K]$/.test(cleanRut) && !/^[0-9]{7,8}[-]?[0-9K]$/.test(cleanRut)) {
    return false;
  }

  const digits = cleanRut.replace(/[^0-9K]/g, '');
  if (digits.length < 8 || digits.length > 9) return false;

  const body = digits.slice(0, -1);
  const verifier = digits.slice(-1);
  const normalizedVerifier = verifier === 'K' ? '10' : verifier;
  let sum = 0;
  let multiplier = 2;

  for (let i = body.length - 1; i >= 0; i--) {
    sum += Number(body[i]) * multiplier;
    multiplier = multiplier === 7 ? 2 : multiplier + 1;
  }

  const remainder = 11 - (sum % 11);
  const expected = remainder === 11 ? '0' : remainder === 10 ? 'K' : String(remainder);

  return expected === verifier;
}

function toDateInput(date) {
  const d = new Date(date || Date.now());
  const offset = d.getTimezoneOffset();
  const local = new Date(d.getTime() - offset * 60000);
  return local.toISOString().slice(0, 10);
}

function isValidDateInput(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00`);
  return !Number.isNaN(date.getTime()) && toDateInput(date) === value;
}

function setFlash(req, type, message) {
  req.session.flash = { type, message };
}

function postgresSql(sql) {
  let placeholder = 0;
  return sql.replace(/\?/g, () => `$${++placeholder}`);
}

function query(sql, params = []) {
  const client = transactionContext.getStore();
  if (usesSupabase) {
    return (client || pool).query(postgresSql(sql), params);
  }
  return new Promise((resolve, reject) => {
    db.all(sql, params, (error, rows) => {
      if (error) return reject(error);
      resolve({ rows: rows || [], rowCount: rows ? rows.length : 0 });
    });
  });
}

async function run(sql, params = []) {
  if (!usesSupabase) {
    return new Promise((resolve, reject) => {
      db.run(sql, params, function (error) {
        if (error) return reject(error);
        resolve({ id: this.lastID, changes: this.changes });
      });
    });
  }

  const isInsert = /^\s*INSERT\b/i.test(sql);
  const insertSql = isInsert && !/\bRETURNING\b/i.test(sql)
    ? sql.replace(/;\s*$/, '') + ' RETURNING id'
    : sql;
  const result = await query(insertSql, params);
  return {
    id: result.rows[0] ? result.rows[0].id : null,
    changes: result.rowCount
  };
}

async function get(sql, params = []) {
  if (!usesSupabase) {
    return new Promise((resolve, reject) => {
      db.get(sql, params, (error, row) => {
        if (error) return reject(error);
        resolve(row);
      });
    });
  }

  const result = await query(sql, params);
  return result.rows[0];
}

async function all(sql, params = []) {
  if (!usesSupabase) {
    return new Promise((resolve, reject) => {
      db.all(sql, params, (error, rows) => {
        if (error) return reject(error);
        resolve(rows || []);
      });
    });
  }

  const result = await query(sql, params);
  return result.rows;
}

async function withTransaction(callback) {
  if (!usesSupabase) {
    await run('BEGIN IMMEDIATE');
    try {
      const result = await callback();
      await run('COMMIT');
      return result;
    } catch (error) {
      await run('ROLLBACK');
      throw error;
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await transactionContext.run(client, callback);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      console.error('No se pudo revertir la transacción:', rollbackError.message);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function ensureSchema() {
  if (usesSupabase) {
    const schema = fs.readFileSync(path.join(__dirname, 'database-schema.sql'), 'utf8');
    await pool.query(schema);
    await migratePostgresUserRoleConstraint(pool);
    return;
  }

  const schema = fs.readFileSync(path.join(__dirname, 'database-schema.sqlite.sql'), 'utf8');
  await new Promise((resolve, reject) => {
    db.exec(schema, (error) => error ? reject(error) : resolve());
  });
  await migrateSqliteUserRoleConstraint({ get, all, run });
}

const demoAccounts = [
  { email: 'admin@educontrol.cl', password: 'admin123' },
  { email: 'profesor@educontrol.cl', password: 'profesor123' },
  { email: 'estudiante@educontrol.cl', password: 'estudiante123' }
];

async function disableDefaultCredentials() {
  for (const account of demoAccounts) {
    const user = await get('SELECT id, password_hash FROM users WHERE email = ?', [account.email]);
    if (user && bcrypt.compareSync(account.password, user.password_hash)) {
      await run('UPDATE users SET active = 0 WHERE id = ?', [user.id]);
    }
  }
}

async function bootstrapProductionAdmin() {
  const activeAdmin = await get(
    "SELECT id FROM users WHERE role = 'admin' AND active = 1 LIMIT 1"
  );
  if (activeAdmin) return;

  const email = String(process.env.EDUCONTROL_INITIAL_ADMIN_EMAIL || '').trim();
  const password = String(process.env.EDUCONTROL_INITIAL_ADMIN_PASSWORD || '');
  const rut = String(process.env.EDUCONTROL_INITIAL_ADMIN_RUT || '').trim();
  const fullName = String(process.env.EDUCONTROL_INITIAL_ADMIN_NAME || '').trim();
  if (!email || !password || !rut || !fullName) {
    throw new Error(
      'No hay un administrador activo. Configura EDUCONTROL_INITIAL_ADMIN_EMAIL, ' +
      'EDUCONTROL_INITIAL_ADMIN_PASSWORD, EDUCONTROL_INITIAL_ADMIN_RUT y ' +
      'EDUCONTROL_INITIAL_ADMIN_NAME para el aprovisionamiento inicial.'
    );
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 16 ||
      !validateRut(rut) || fullName.length < 2) {
    throw new Error('La configuración del administrador inicial no cumple los requisitos de seguridad.');
  }

  const existingEmail = await get(
    'SELECT id, role FROM users WHERE lower(email) = lower(?)',
    [email]
  );
  if (existingEmail && existingEmail.role !== 'admin') {
    throw new Error('El correo configurado para el administrador ya pertenece a otro perfil.');
  }
  const existingRut = await get('SELECT id FROM users WHERE rut = ?', [rut]);
  if (existingRut && (!existingEmail || Number(existingRut.id) !== Number(existingEmail.id))) {
    throw new Error('El RUT configurado para el administrador ya está asociado a otra cuenta.');
  }

  const passwordHash = bcrypt.hashSync(password, 12);
  if (existingEmail) {
    await run(
      'UPDATE users SET rut = ?, full_name = ?, password_hash = ?, active = 1 WHERE id = ?',
      [rut, fullName, passwordHash, existingEmail.id]
    );
  } else {
    await run(
      'INSERT INTO users (rut, full_name, email, password_hash, role, active) VALUES (?, ?, ?, ?, ?, 1)',
      [rut, fullName, email, passwordHash, 'admin']
    );
  }
}

async function seedDemoUsers() {
  const demoUsersEnabled = process.env.EDUCONTROL_ENABLE_DEMO_USERS === 'true';
  if (demoUsersEnabled && process.env.NODE_ENV === 'production') {
    throw new Error('EDUCONTROL_ENABLE_DEMO_USERS no se permite en producción.');
  }
  if (!demoUsersEnabled) {
    await disableDefaultCredentials();
    if (process.env.NODE_ENV === 'production') await bootstrapProductionAdmin();
    return;
  }

  for (const account of demoAccounts) {
    const user = await get(
      'SELECT id, password_hash FROM users WHERE email = ?',
      [account.email]
    );
    if (user && bcrypt.compareSync(account.password, user.password_hash)) {
      await run('UPDATE users SET active = 1 WHERE id = ?', [user.id]);
    }
  }

  const existingAdmin = await get('SELECT id FROM users WHERE email = ?', ['admin@educontrol.cl']);
  if (!existingAdmin) {
    const adminHash = bcrypt.hashSync('admin123', 10);
    await run(
      'INSERT INTO users (rut, full_name, email, password_hash, role, active) VALUES (?, ?, ?, ?, ?, 1)',
      ['11111111-1', 'Administrador General', 'admin@educontrol.cl', adminHash, 'admin']
    );
  }

  const existingTeacher = await get('SELECT id FROM users WHERE email = ?', ['profesor@educontrol.cl']);
  if (!existingTeacher) {
    const teacherHash = bcrypt.hashSync('profesor123', 10);
    await run(
      'INSERT INTO users (rut, full_name, email, password_hash, role, active) VALUES (?, ?, ?, ?, ?, 1)',
      ['22222222-2', 'Prof. Laura Gómez', 'profesor@educontrol.cl', teacherHash, 'profesor']
    );
  }

  const existingStudent = await get('SELECT id FROM users WHERE email = ?', ['estudiante@educontrol.cl']);
  if (!existingStudent) {
    const studentHash = bcrypt.hashSync('estudiante123', 10);
    await run(
      'INSERT INTO users (rut, full_name, email, password_hash, role, active) VALUES (?, ?, ?, ?, ?, 1)',
      ['33333333-3', 'Ana Torres', 'estudiante@educontrol.cl', studentHash, 'estudiante']
    );
  }

  const existingCourse = await get('SELECT id FROM courses WHERE name = ?', ['Matemática I']);
  if (!existingCourse) {
    const teacher = await get('SELECT id FROM users WHERE email = ?', ['profesor@educontrol.cl']);
    await run(
      'INSERT INTO courses (name, level, academic_year, teacher_id, status) VALUES (?, ?, ?, ?, ?)',
      ['Matemática I', 'Primer Año', String(new Date().getFullYear()), teacher.id, 'activo']
    );
  }

  const studentRecord = await get('SELECT id FROM students WHERE rut = ?', ['33333333-3']);
  if (!studentRecord) {
    await run(
      'INSERT INTO students (rut, first_name, last_name, email, status, inscription_date) VALUES (?, ?, ?, ?, ?, ?)',
      ['33333333-3', 'Ana', 'Torres', 'estudiante@educontrol.cl', 'activo', toDateInput(new Date())]
    );
  }

  const course = await get('SELECT id FROM courses WHERE name = ?', ['Matemática I']);
  const enrolledStudent = await get('SELECT id FROM students WHERE rut = ?', ['33333333-3']);
  if (course && enrolledStudent) {
    const existingEnrollment = await get('SELECT id FROM enrollments WHERE student_id = ? AND course_id = ? AND academic_year = ?', [enrolledStudent.id, course.id, String(new Date().getFullYear())]);
    if (!existingEnrollment) {
      await run(
        'INSERT INTO enrollments (student_id, course_id, academic_year, status) VALUES (?, ?, ?, ?)',
        [enrolledStudent.id, course.id, String(new Date().getFullYear()), 'activo']
      );
    }
  }
}

async function logAudit(userId, entityType, entityId, action, details) {
  await run(
    'INSERT INTO audit_log (user_id, entity_type, entity_id, action, details) VALUES (?, ?, ?, ?, ?)',
    [userId, entityType, entityId, action, JSON.stringify(details)]
  );
}

async function reconcileAllAttendanceAlerts(teacherId = null) {
  const params = [];
  let teacherFilter = '';
  if (teacherId !== null) {
    teacherFilter = ' AND c.teacher_id = ?';
    params.push(teacherId);
  }

  const enrollments = await all(`
    SELECT DISTINCT e.student_id, c.id AS course_id, c.academic_year
    FROM enrollments e
    JOIN students s ON s.id = e.student_id
    JOIN courses c ON c.id = e.course_id
    WHERE e.status = 'activo' AND s.status = 'activo' AND c.status = 'activo'${teacherFilter}
    ORDER BY c.id, e.student_id
  `, params);

  for (const enrollment of enrollments) {
    await reconcileAttendanceAlerts({
      studentId: enrollment.student_id,
      courseId: enrollment.course_id,
      academicYear: enrollment.academic_year,
      db: { all, get, run }
    });
  }
}

function requireAuth(req, res, next) {
  if (!req.session.user) {
    return res.redirect('/login');
  }
  res.locals.user = req.session.user;
  next();
}

function requireRole(required) {
  return (req, res, next) => {
    if (!req.session.user) {
      return res.redirect('/login');
    }
    if (required && req.session.user.role !== required) {
      return res.redirect('/dashboard');
    }
    res.locals.user = req.session.user;
    next();
  };
}

function requireReportAccess(req, res, next) {
  if (!req.session.user) return res.redirect('/login');
  if (!['admin', 'profesor'].includes(req.session.user.role)) {
    return res.status(403).send('No tienes permiso para consultar informes.');
  }
  res.locals.user = req.session.user;
  next();
}

function apiUser(user) {
  return {
    id: Number(user.id),
    rut: user.rut,
    full_name: user.full_name,
    email: user.email,
    role: user.role
  };
}

function createTokenPair() {
  const accessToken = createToken();
  const refreshToken = createToken();
  const now = Math.floor(Date.now() / 1000);
  return {
    accessToken,
    refreshToken,
    accessExpiresAt: now + 15 * 60,
    refreshExpiresAt: now + 30 * 24 * 60 * 60
  };
}

function sendApiError(res, error) {
  const status = error instanceof SyncError ? error.statusCode : error.statusCode || 500;
  const payload = {
    error: error.code || 'internal_error',
    message: status === 500 ? 'Ocurrió un error interno. Intenta nuevamente.' : error.message
  };
  if (error.details) payload.details = error.details;
  return res.status(status).json(payload);
}

async function requireApiAuth(req, res, next) {
  const match = /^Bearer\s+([A-Za-z0-9_-]+)$/i.exec(req.get('Authorization') || '');
  if (!match) {
    return res.status(401).json({ error: 'unauthorized', message: 'Debes autenticarte para sincronizar.' });
  }
  try {
    const tokenHash = hashToken(match[1]);
    const now = Math.floor(Date.now() / 1000);
    const session = await get(`
      SELECT u.id, u.rut, u.full_name, u.email, u.role, u.active, s.id AS session_id
      FROM api_sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.access_token_hash = ? AND s.access_expires_at > ?
        AND s.revoked_at IS NULL AND u.active = 1
    `, [tokenHash, now]);
    if (!session) {
      return res.status(401).json({ error: 'invalid_token', message: 'La sesión expiró o fue revocada.' });
    }
    req.apiUser = apiUser(session);
    req.apiSessionId = session.session_id;
    return next();
  } catch (error) {
    return next(error);
  }
}

function parseReportFilters(query, reportType) {
  function parseId(value, label) {
    if (value === undefined || value === '') return null;
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      const error = new Error(`El identificador de ${label} no es válido.`);
      error.statusCode = 400;
      throw error;
    }
    return parsed;
  }

  const dateFrom = query.dateFrom === undefined ? '' : query.dateFrom;
  const dateTo = query.dateTo === undefined ? '' : query.dateTo;
  for (const [label, value] of [['inicial', dateFrom], ['final', dateTo]]) {
    if (typeof value !== 'string' || (value && !isValidDateInput(value))) {
      const error = new Error(`La fecha ${label} no es válida.`);
      error.statusCode = 400;
      throw error;
    }
  }
  if (dateFrom && dateTo && dateFrom > dateTo) {
    const error = new Error('La fecha inicial no puede ser posterior a la fecha final.');
    error.statusCode = 400;
    throw error;
  }

  return {
    courseId: reportType === 'student' ? null : parseId(query.courseId, 'curso'),
    studentId: reportType === 'student' ? parseId(query.studentId, 'estudiante') : null,
    dateFrom,
    dateTo
  };
}

function parsePositiveId(value, label) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    const error = new Error(`El identificador de ${label} no es válido.`);
    error.statusCode = 400;
    throw error;
  }
  return parsed;
}

function parseGuardianDateFilters(query) {
  const dateFrom = query.dateFrom === undefined ? '' : query.dateFrom;
  const dateTo = query.dateTo === undefined ? '' : query.dateTo;
  for (const [label, value] of [['inicial', dateFrom], ['final', dateTo]]) {
    if (typeof value !== 'string' || (value && !isValidDateInput(value))) {
      const error = new Error(`La fecha ${label} no es válida.`);
      error.statusCode = 400;
      throw error;
    }
  }
  if (dateFrom && dateTo && dateFrom > dateTo) {
    const error = new Error('La fecha inicial no puede ser posterior a la fecha final.');
    error.statusCode = 400;
    throw error;
  }
  return { dateFrom, dateTo };
}

app.use((req, res, next) => {
  res.locals.user = req.session.user || null;
  res.locals.flash = req.session.flash || null;
  delete req.session.flash;
  next();
});

app.post('/api/v1/auth/login', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (!email || !password || email.length > 254 || password.length > 256) {
    return res.status(400).json({ error: 'invalid_credentials', message: 'Ingresa un correo y contraseña válidos.' });
  }
  try {
    const user = await get('SELECT * FROM users WHERE lower(email) = lower(?) AND active = 1', [email]);
    if (!user || !bcrypt.compareSync(password, user.password_hash)) {
      return res.status(401).json({ error: 'invalid_credentials', message: 'Credenciales inválidas.' });
    }
    const tokens = createTokenPair();
    const sessionId = crypto.randomUUID();
    await run(`
      INSERT INTO api_sessions
        (id, user_id, access_token_hash, refresh_token_hash, access_expires_at, refresh_expires_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `, [
      sessionId,
      user.id,
      hashToken(tokens.accessToken),
      hashToken(tokens.refreshToken),
      tokens.accessExpiresAt,
      tokens.refreshExpiresAt
    ]);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      access_token: tokens.accessToken,
      refresh_token: tokens.refreshToken,
      expires_in: 15 * 60,
      user: apiUser(user)
    });
  } catch (error) {
    return sendApiError(res, error);
  }
});

app.post('/api/v1/auth/refresh', async (req, res) => {
  const refreshToken = String(req.body.refresh_token || '');
  if (!refreshToken || refreshToken.length > 128) {
    return res.status(400).json({ error: 'invalid_refresh_token', message: 'El token de renovación no es válido.' });
  }
  try {
    const now = Math.floor(Date.now() / 1000);
    const session = await get(`
      SELECT s.id, s.user_id, u.rut, u.full_name, u.email, u.role, u.active
      FROM api_sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.refresh_token_hash = ? AND s.refresh_expires_at > ?
        AND s.revoked_at IS NULL AND u.active = 1
    `, [hashToken(refreshToken), now]);
    if (!session) {
      return res.status(401).json({ error: 'invalid_refresh_token', message: 'La sesión expiró o fue revocada.' });
    }
    const tokens = createTokenPair();
    const result = await run(`
      UPDATE api_sessions
      SET access_token_hash = ?, refresh_token_hash = ?, access_expires_at = ?,
        refresh_expires_at = ?
      WHERE id = ? AND refresh_token_hash = ? AND revoked_at IS NULL
    `, [
      hashToken(tokens.accessToken),
      hashToken(tokens.refreshToken),
      tokens.accessExpiresAt,
      tokens.refreshExpiresAt,
      session.id,
      hashToken(refreshToken)
    ]);
    if (!result.changes) {
      return res.status(401).json({ error: 'refresh_reused', message: 'El token ya fue renovado.' });
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      access_token: tokens.accessToken,
      refresh_token: tokens.refreshToken,
      expires_in: 15 * 60,
      user: apiUser(session)
    });
  } catch (error) {
    return sendApiError(res, error);
  }
});

app.post('/api/v1/auth/logout', requireApiAuth, async (req, res) => {
  try {
    await run('UPDATE api_sessions SET revoked_at = ? WHERE id = ?', [
      Math.floor(Date.now() / 1000),
      req.apiSessionId
    ]);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(204).end();
  } catch (error) {
    return sendApiError(res, error);
  }
});

app.get('/api/v1/auth/me', requireApiAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  return res.json({ user: req.apiUser });
});

app.get('/api/v1/sync/pull', requireApiAuth, async (req, res) => {
  try {
    const result = await pullChanges(
      { all, get },
      req.apiUser,
      req.query.cursor === undefined ? 0 : req.query.cursor,
      req.query.limit
    );
    res.setHeader('Cache-Control', 'no-store');
    return res.json(result);
  } catch (error) {
    return sendApiError(res, error);
  }
});

app.post('/api/v1/sync/push', requireApiAuth, async (req, res) => {
  try {
    const result = await applyOperation({
      db: { all, get, run },
      withTransaction,
      logAudit,
      reconcileAttendanceAlerts,
      bcrypt,
      user: req.apiUser,
      operation: req.body.operation
    });
    res.setHeader('Cache-Control', 'no-store');
    return res.json(result);
  } catch (error) {
    return sendApiError(res, error);
  }
});

app.post('/api/v1/attendance/qr/resolve', requireApiAuth, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const result = await resolveStudentQr({
      db: { get },
      user: req.apiUser,
      code: req.body && req.body.code,
      courseId: Number(req.body && req.body.course_id),
      attendanceDate: req.body && req.body.attendance_date
    });
    return res.json(result);
  } catch (error) {
    if (error instanceof StudentQrError) {
      return res.status(error.statusCode).json({ error: error.code, message: error.message });
    }
    return sendApiError(res, error);
  }
});

app.get('/', (req, res) => {
  if (req.session.user) {
    return res.redirect('/dashboard');
  }
  res.redirect('/login');
});

app.get('/login', (req, res) => {
  res.render('login', { title: 'Iniciar sesión' });
});

app.post('/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    setFlash(req, 'error', 'Debes ingresar correo y contraseña.');
    return res.redirect('/login');
  }

  const user = await get('SELECT * FROM users WHERE email = ? AND active = 1', [String(email).trim()]);
  if (!user || !bcrypt.compareSync(String(password), user.password_hash)) {
    setFlash(req, 'error', 'Credenciales inválidas.');
    return res.redirect('/login');
  }

  req.session.user = {
    id: user.id,
    rut: user.rut,
    full_name: user.full_name,
    email: user.email,
    role: user.role
  };

  setFlash(req, 'success', `Bienvenido(a), ${user.full_name}.`);
  return res.redirect('/dashboard');
});

app.get('/logout', (req, res) => {
  req.session.destroy(() => {
    res.redirect('/login');
  });
});

app.get('/dashboard', requireAuth, async (req, res) => {
  const user = req.session.user;

  if (user.role === 'admin') {
    const today = new Date();
    const todayDate = toDateInput(today);
    const monthStartDate = new Date(today);
    monthStartDate.setDate(monthStartDate.getDate() - 29);
    const periodStart = toDateInput(monthStartDate);
    const weekStartDate = new Date(today);
    weekStartDate.setDate(weekStartDate.getDate() - 6);
    const weekStart = toDateInput(weekStartDate);

    const [
      totalStudents,
      totalTeachers,
      totalCourses,
      todayRecords,
      attendanceSummary,
      attendanceByDay,
      studentsWithMostAbsences,
      courseStats,
      recentAudits,
      alertSummary,
      recentAlerts
    ] = await Promise.all([
      get('SELECT COUNT(*) as total FROM students'),
      get('SELECT COUNT(*) as total FROM users WHERE role = ?', ['profesor']),
      get('SELECT COUNT(*) as total FROM courses'),
      get('SELECT COUNT(*) as total FROM attendance WHERE attendance_date = ?', [todayDate]),
      get(`
        SELECT
          COUNT(CASE WHEN status <> 'Justificado' THEN 1 END) AS total,
          SUM(CASE WHEN status IN ('Presente', 'Atrasado') THEN 1 ELSE 0 END) AS attended
        FROM attendance
        WHERE attendance_date >= ? AND attendance_date <= ?
      `, [periodStart, todayDate]),
      all(`
        SELECT attendance_date,
          SUM(CASE WHEN status = 'Presente' THEN 1 ELSE 0 END) AS present,
          SUM(CASE WHEN status = 'Ausente' THEN 1 ELSE 0 END) AS absent,
          SUM(CASE WHEN status = 'Atrasado' THEN 1 ELSE 0 END) AS late,
          SUM(CASE WHEN status = 'Justificado' THEN 1 ELSE 0 END) AS justified
        FROM attendance
        WHERE attendance_date >= ? AND attendance_date <= ?
        GROUP BY attendance_date
        ORDER BY attendance_date
      `, [weekStart, todayDate]),
      all(`
        SELECT s.id, s.first_name, s.last_name,
          SUM(CASE WHEN a.status = 'Ausente' THEN 1 ELSE 0 END) AS absences,
          COUNT(CASE WHEN a.status <> 'Justificado' THEN 1 END) AS records
        FROM students s
        JOIN attendance a ON a.student_id = s.id
        WHERE s.status = 'activo' AND a.attendance_date >= ? AND a.attendance_date <= ?
        GROUP BY s.id, s.first_name, s.last_name
        HAVING SUM(CASE WHEN a.status = 'Ausente' THEN 1 ELSE 0 END) > 0
        ORDER BY absences DESC, s.last_name, s.first_name
        LIMIT 8
      `, [periodStart, todayDate]),
      all(`
        SELECT c.id, c.name, c.level, c.status,
          (SELECT COUNT(*) FROM enrollments e WHERE e.course_id = c.id AND e.status = 'activo') AS student_count,
          (SELECT COUNT(*) FROM attendance a
            WHERE a.course_id = c.id AND a.attendance_date >= ? AND a.attendance_date <= ?) AS records,
          (SELECT COUNT(*) FROM attendance a
            WHERE a.course_id = c.id AND a.attendance_date >= ? AND a.attendance_date <= ?
              AND a.status IN ('Presente', 'Atrasado')) AS attended,
          (SELECT COUNT(*) FROM attendance a
            WHERE a.course_id = c.id AND a.attendance_date >= ? AND a.attendance_date <= ?
              AND a.status <> 'Justificado') AS evaluable_records
        FROM courses c
        ORDER BY c.status DESC, c.name
      `, [periodStart, todayDate, periodStart, todayDate, periodStart, todayDate]),
      all('SELECT a.*, u.full_name FROM audit_log a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.created_at DESC LIMIT 8'),
      get(`
        SELECT COUNT(*) AS total,
          COUNT(CASE WHEN status = 'pendiente' THEN 1 END) AS pending
        FROM attendance_alerts
        WHERE status IN ('pendiente', 'revisada')
      `),
      all(`
        SELECT aa.*, s.first_name, s.last_name, c.name AS course_name
        FROM attendance_alerts aa
        JOIN students s ON s.id = aa.student_id
        JOIN courses c ON c.id = aa.course_id
        WHERE aa.status IN ('pendiente', 'revisada')
        ORDER BY CASE aa.status WHEN 'pendiente' THEN 0 ELSE 1 END, aa.generated_at DESC
        LIMIT 5
      `)
    ]);

    const dailyAttendance = new Map(attendanceByDay.map((row) => [row.attendance_date, row]));
    const attendanceChart = [];
    for (let offset = 0; offset < 7; offset++) {
      const date = new Date(weekStartDate);
      date.setDate(date.getDate() + offset);
      const dateValue = toDateInput(date);
      const row = dailyAttendance.get(dateValue) || {};
      const counts = {
        present: Number(row.present || 0),
        absent: Number(row.absent || 0),
        late: Number(row.late || 0),
        justified: Number(row.justified || 0)
      };
      attendanceChart.push({
        date: dateValue,
        label: new Intl.DateTimeFormat('es-CL', { weekday: 'short', day: '2-digit' }).format(date),
        ...counts,
        total: counts.present + counts.absent + counts.late + counts.justified
      });
    }

    const chartMaximum = Math.max(1, ...attendanceChart.map((day) => day.total));
    attendanceChart.forEach((day) => {
      day.height = (day.total / chartMaximum) * 100;
      day.presentHeight = day.total ? (day.present / day.total) * 100 : 0;
      day.absentHeight = day.total ? (day.absent / day.total) * 100 : 0;
      day.lateHeight = day.total ? (day.late / day.total) * 100 : 0;
      day.justifiedHeight = day.total ? (day.justified / day.total) * 100 : 0;
    });

    const attendanceTotal = Number(attendanceSummary.total || 0);
    const attendanceRate = attendanceTotal
      ? ((Number(attendanceSummary.attended || 0) / attendanceTotal) * 100).toFixed(1)
      : null;

    return res.render('dashboard-admin', {
      title: 'Panel administrativo',
      stats: {
        totalStudents: Number(totalStudents.total || 0),
        totalTeachers: Number(totalTeachers.total || 0),
        totalCourses: Number(totalCourses.total || 0),
        todayRecords: Number(todayRecords.total || 0),
        attendanceRate,
        attendanceTotal,
        openAlerts: Number(alertSummary.total || 0),
        pendingAlerts: Number(alertSummary.pending || 0)
      },
      attendanceChart,
      studentsWithMostAbsences: studentsWithMostAbsences.map((student) => ({
        ...student,
        absences: Number(student.absences || 0),
        records: Number(student.records || 0),
        absenceRate: student.records
          ? ((Number(student.absences || 0) / Number(student.records)) * 100).toFixed(1)
          : '0.0'
      })),
      courseStats: courseStats.map((course) => {
        const records = Number(course.records || 0);
        const evaluableRecords = Number(course.evaluable_records || 0);
        return {
          ...course,
          student_count: Number(course.student_count || 0),
          records,
          evaluableRecords,
          attendanceRate: evaluableRecords
            ? ((Number(course.attended || 0) / evaluableRecords) * 100).toFixed(1)
            : null
        };
      }),
      recentAlerts,
      recentAudits,
      periodStart,
      todayDate
    });
  }

  if (user.role === 'profesor') {
    const courses = await all('SELECT * FROM courses WHERE teacher_id = ? ORDER BY name', [user.id]);
    const studentCount = await get('SELECT COUNT(*) as total FROM enrollments e JOIN courses c ON c.id = e.course_id WHERE c.teacher_id = ?', [user.id]);
    const alertCount = await get(`
      SELECT COUNT(*) AS total FROM attendance_alerts aa
      JOIN courses c ON c.id = aa.course_id
      WHERE c.teacher_id = ? AND aa.status IN ('pendiente', 'revisada')
    `, [user.id]);
    return res.render('dashboard-profesor', {
      title: 'Panel del profesor',
      courses,
      studentCount: studentCount.total,
      alertCount: Number(alertCount.total || 0)
    });
  }

  if (user.role === 'estudiante') {
    const student = await get('SELECT * FROM students WHERE email = ? OR rut = ?', [user.email, user.rut]);
    const courses = await all(`
      SELECT c.*, e.academic_year
      FROM enrollments e
      JOIN courses c ON c.id = e.course_id
      WHERE e.student_id = ?
      ORDER BY e.academic_year DESC, c.name
    `, [student ? student.id : 0]);
    const summary = await get(`
      SELECT
        COUNT(*) AS total_clases,
        COUNT(CASE WHEN status <> 'Justificado' THEN 1 END) AS total_evaluable,
        SUM(CASE WHEN status = 'Presente' THEN 1 ELSE 0 END) AS asistencias,
        SUM(CASE WHEN status = 'Atrasado' THEN 1 ELSE 0 END) AS atrasos,
        SUM(CASE WHEN status = 'Ausente' THEN 1 ELSE 0 END) AS ausencias,
        SUM(CASE WHEN status = 'Justificado' THEN 1 ELSE 0 END) AS justificadas
      FROM attendance
      WHERE student_id = ?
    `, [student ? student.id : 0]);

    const total = Number(summary.total_evaluable || 0);
    const present = Number(summary.asistencias || 0) + Number(summary.atrasos || 0);
    const attendancePct = total > 0 ? ((present / total) * 100).toFixed(1) : null;
    const lastRecord = await get('SELECT attendance_date, status FROM attendance WHERE student_id = ? ORDER BY attendance_date DESC LIMIT 1', [student ? student.id : 0]);

    return res.render('dashboard-estudiante', {
      title: 'Panel del estudiante',
      student,
      courses,
      summary,
      attendancePct,
      lastRecord
    });
  }

  if (user.role === 'apoderado') {
    const [students, guardianAlerts] = await Promise.all([
      getGuardianStudents(all, user.id),
      getGuardianAlerts(all, user.id)
    ]);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.render('dashboard-apoderado', {
      title: 'Panel del apoderado',
      students,
      recentAlerts: guardianAlerts.slice(0, 5),
      pendingAlertCount: guardianAlerts.filter((alert) => alert.status === 'pendiente').length
    });
  }

  return res.status(403).send('Perfil de usuario no reconocido.');
});

async function renderAttendanceAlerts(req, res, canManageAlerts) {
  const statusFilter = alertStatuses.includes(req.query.status) ? req.query.status : '';
  const scopeConditions = [];
  const scopeParams = [];

  if (!canManageAlerts) {
    scopeConditions.push('c.teacher_id = ?');
    scopeParams.push(req.session.user.id);
  }

  const scopeWhere = scopeConditions.length ? `WHERE ${scopeConditions.join(' AND ')}` : '';
  const listConditions = [...scopeConditions];
  const listParams = [...scopeParams];
  if (statusFilter) {
    listConditions.push('aa.status = ?');
    listParams.push(statusFilter);
  }
  const listWhere = listConditions.length ? `WHERE ${listConditions.join(' AND ')}` : '';

  const [alerts, summary] = await Promise.all([
    all(`
      SELECT aa.*, s.first_name, s.last_name, c.name AS course_name, c.level AS course_level,
        u.full_name AS resolved_by_name
      FROM attendance_alerts aa
      JOIN students s ON s.id = aa.student_id
      JOIN courses c ON c.id = aa.course_id
      LEFT JOIN users u ON u.id = aa.resolved_by
      ${listWhere}
      ORDER BY CASE aa.status
        WHEN 'pendiente' THEN 0
        WHEN 'revisada' THEN 1
        ELSE 2
      END, aa.generated_at DESC
    `, listParams),
    get(`
      SELECT
        COUNT(CASE WHEN aa.status = 'pendiente' THEN 1 END) AS pending,
        COUNT(CASE WHEN aa.status = 'revisada' THEN 1 END) AS reviewed,
        COUNT(CASE WHEN aa.status = 'resuelta' THEN 1 END) AS resolved
      FROM attendance_alerts aa
      JOIN courses c ON c.id = aa.course_id
      ${scopeWhere}
    `, scopeParams)
  ]);

  res.render('attendance-alerts', {
    title: canManageAlerts ? 'Alertas de asistencia' : 'Alertas de mis cursos',
    alerts,
    summary: {
      pending: Number(summary.pending || 0),
      reviewed: Number(summary.reviewed || 0),
      resolved: Number(summary.resolved || 0)
    },
    selectedStatus: statusFilter,
    canManageAlerts,
    alertsPath: canManageAlerts ? '/admin/alertas' : '/profesor/alertas'
  });
}

app.get('/admin/alertas', requireRole('admin'), async (req, res) => {
  await renderAttendanceAlerts(req, res, true);
});

app.get('/profesor/alertas', requireRole('profesor'), async (req, res) => {
  await renderAttendanceAlerts(req, res, false);
});

app.post('/admin/alertas/:id/estado', requireRole('admin'), async (req, res) => {
  const alertId = Number(req.params.id);
  const nextStatus = req.body.status;
  if (!Number.isInteger(alertId) || alertId <= 0 || !alertStatuses.includes(nextStatus)) {
    setFlash(req, 'error', 'El estado o la alerta seleccionada no son válidos.');
    return res.redirect('/admin/alertas');
  }

  const alert = await get('SELECT id, status FROM attendance_alerts WHERE id = ?', [alertId]);
  if (!alert) {
    setFlash(req, 'error', 'La alerta seleccionada no existe.');
    return res.redirect('/admin/alertas');
  }
  if (alert.status === 'resuelta' && nextStatus !== 'resuelta') {
    setFlash(req, 'error', 'Una alerta resuelta no se puede volver a abrir.');
    return res.redirect('/admin/alertas');
  }
  if (alert.status === nextStatus) {
    setFlash(req, 'success', 'La alerta ya tenía ese estado.');
    return res.redirect('/admin/alertas');
  }

  await run(`
    UPDATE attendance_alerts
    SET status = ?,
      resolved_at = CASE WHEN ? = 'resuelta' THEN CURRENT_TIMESTAMP ELSE NULL END,
      resolved_by = CASE WHEN ? = 'resuelta' THEN ? ELSE NULL END,
      resolution_note = CASE WHEN ? = 'resuelta' THEN 'Resuelta por administrador' ELSE NULL END,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `, [nextStatus, nextStatus, nextStatus, req.session.user.id, nextStatus, alertId]);
  await logAudit(req.session.user.id, 'attendance_alert', alertId, 'status_change', { status: nextStatus });
  setFlash(req, 'success', 'Estado de alerta actualizado.');
  return res.redirect('/admin/alertas');
});

app.get('/admin/crear', requireRole('admin'), async (req, res) => {
  const students = await all('SELECT * FROM students ORDER BY last_name, first_name');
  const teachers = await all('SELECT * FROM users WHERE role = ? ORDER BY full_name', ['profesor']);
  const courses = await all('SELECT * FROM courses ORDER BY name');
  const enrollments = await all(`
    SELECT e.*, s.first_name, s.last_name, s.rut, c.name as course_name, c.academic_year
    FROM enrollments e
    JOIN students s ON s.id = e.student_id
    JOIN courses c ON c.id = e.course_id
    ORDER BY e.academic_year DESC, c.name, s.last_name
  `);

  res.render('admin-crear', {
    title: 'Crear registros',
    students,
    teachers,
    courses,
    enrollments
  });
});

app.get('/admin/estudiantes', requireRole('admin'), async (req, res) => {
  const students = await all(`
    SELECT s.*,
      (
        SELECT q.id FROM student_qr_credentials q
        WHERE q.student_id = s.id AND q.revoked_at IS NULL
      ) AS active_qr_id
    FROM students s
    ORDER BY s.last_name, s.first_name
  `);
  const courses = await all('SELECT * FROM courses WHERE status = ? ORDER BY name', ['activo']);
  res.render('admin-estudiantes', { title: 'Gestión de estudiantes', students, courses });
});

app.post('/admin/estudiantes/:studentId/qr', requireRole('admin'), async (req, res) => {
  const studentId = Number(req.params.studentId);
  if (!Number.isSafeInteger(studentId) || studentId <= 0) {
    setFlash(req, 'error', 'El estudiante seleccionado no es válido.');
    return res.redirect('/admin/estudiantes');
  }

  const token = createStudentQrToken();
  const code = createStudentQrCode(token);
  try {
    const qrDataUrl = await QRCode.toDataURL(code, {
      errorCorrectionLevel: 'M',
      margin: 4,
      width: 512
    });
    const issuance = await withTransaction(async () => {
      const student = await get(
        'SELECT id, first_name, last_name, status FROM students WHERE id = ?' +
          (usesSupabase ? ' FOR UPDATE' : ''),
        [studentId]
      );
      if (!student) return { error: 'No se encontró el estudiante seleccionado.' };
      if (student.status !== 'activo') {
        return { error: 'Solo se pueden emitir códigos QR para estudiantes activos.' };
      }

      const currentQr = await get(
        'SELECT id FROM student_qr_credentials WHERE student_id = ? AND revoked_at IS NULL',
        [studentId]
      );
      if (req.body.active_qr_id !== undefined && req.body.active_qr_id !== String(currentQr?.id ?? '')) {
        return { error: 'El código QR cambió desde que abriste el listado. Revisa el estado antes de emitir otro.' };
      }

      await run(`
        UPDATE student_qr_credentials
        SET revoked_at = CURRENT_TIMESTAMP, revoked_by = ?
        WHERE student_id = ? AND revoked_at IS NULL
      `, [req.session.user.id, studentId]);
      await run(`
        INSERT INTO student_qr_credentials (student_id, token_hash, issued_by)
        VALUES (?, ?, ?)
      `, [studentId, hashStudentQrToken(token), req.session.user.id]);
      await logAudit(req.session.user.id, 'student_qr', studentId, 'issue', {
        studentId
      });
      return { student };
    });

    if (issuance.error) {
      setFlash(req, 'error', issuance.error);
      return res.redirect('/admin/estudiantes');
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.render('admin-estudiante-qr', {
      title: 'Código QR del estudiante',
      student: issuance.student,
      qrDataUrl
    });
  } catch (error) {
    console.error('No se pudo emitir el código QR del estudiante:', error.message);
    setFlash(req, 'error', 'No se pudo emitir el código QR. Intenta nuevamente.');
    return res.redirect('/admin/estudiantes');
  }
});

app.post('/admin/estudiantes', requireRole('admin'), async (req, res) => {
  const { rut, first_name, last_name, email, status, inscription_date, course_id } = req.body;

  if (!first_name || !last_name || !rut || !inscription_date) {
    setFlash(req, 'error', 'Faltan datos obligatorios para registrar el estudiante.');
    return res.redirect('/admin/estudiantes');
  }

  if (!validateRut(rut)) {
    setFlash(req, 'error', 'El RUT ingresado no es válido.');
    return res.redirect('/admin/estudiantes');
  }

  const existing = await get('SELECT id FROM students WHERE rut = ?', [rut]);
  if (existing) {
    setFlash(req, 'error', 'Ya existe un estudiante registrado con ese RUT.');
    return res.redirect('/admin/estudiantes');
  }

  try {
    const student = await run(
      'INSERT INTO students (rut, first_name, last_name, email, status, inscription_date) VALUES (?, ?, ?, ?, ?, ?)',
      [rut, first_name, last_name, email || null, status || 'activo', inscription_date]
    );

    if (course_id) {
      const course = await get('SELECT id, academic_year FROM courses WHERE id = ?', [course_id]);
      if (course) {
        const dup = await get('SELECT id FROM enrollments WHERE student_id = ? AND course_id = ? AND academic_year = ?', [student.id, course_id, course.academic_year]);
        if (!dup) {
          await run('INSERT INTO enrollments (student_id, course_id, academic_year, status) VALUES (?, ?, ?, ?)', [student.id, course_id, course.academic_year, 'activo']);
        }
      }
    }

    await logAudit(req.session.user.id, 'student', student.id, 'create', { rut, name: `${first_name} ${last_name}` });
    setFlash(req, 'success', 'Estudiante registrado correctamente.');
    return res.redirect('/admin/estudiantes');
  } catch (error) {
    setFlash(req, 'error', 'No se pudo guardar el estudiante: ' + error.message);
    return res.redirect('/admin/estudiantes');
  }
});

app.get('/admin/profesores', requireRole('admin'), async (req, res) => {
  const teachers = await all('SELECT * FROM users WHERE role = ? ORDER BY full_name', ['profesor']);
  res.render('admin-profesores', { title: 'Gestión de profesores', teachers });
});

app.post('/admin/profesores', requireRole('admin'), async (req, res) => {
  const { rut, full_name, email, password } = req.body;

  if (!rut || !full_name || !email || !password) {
    setFlash(req, 'error', 'Debes completar todos los campos del profesor.');
    return res.redirect('/admin/profesores');
  }

  if (!validateRut(rut)) {
    setFlash(req, 'error', 'El RUT del profesor no es válido.');
    return res.redirect('/admin/profesores');
  }

  const existingUser = await get('SELECT id FROM users WHERE rut = ? OR email = ?', [rut, email]);
  if (existingUser) {
    setFlash(req, 'error', 'Ya existe un usuario con ese RUT o correo.');
    return res.redirect('/admin/profesores');
  }

  const passwordHash = bcrypt.hashSync(password, 10);
  const user = await run('INSERT INTO users (rut, full_name, email, password_hash, role, active) VALUES (?, ?, ?, ?, ?, 1)', [rut, full_name, email, passwordHash, 'profesor']);
  await logAudit(req.session.user.id, 'user', user.id, 'create', { role: 'profesor', email });
  setFlash(req, 'success', 'Profesor registrado correctamente.');
  return res.redirect('/admin/profesores');
});

app.get('/admin/apoderados', requireRole('admin'), async (req, res) => {
  const [guardians, students, links] = await Promise.all([
    all(`
      SELECT u.id, u.rut, u.full_name, u.email, u.active,
        COUNT(gs.id) AS linked_student_count
      FROM users u
      LEFT JOIN guardian_students gs
        ON gs.guardian_user_id = u.id AND gs.active = 1
      WHERE u.role = ?
      GROUP BY u.id, u.rut, u.full_name, u.email, u.active
      ORDER BY u.full_name
    `, ['apoderado']),
    all('SELECT id, first_name, last_name, rut, status FROM students ORDER BY last_name, first_name'),
    all(`
      SELECT gs.guardian_user_id, gs.student_id, gs.relationship, gs.linked_at,
        s.first_name, s.last_name, s.rut
      FROM guardian_students gs
      JOIN users u ON u.id = gs.guardian_user_id AND u.role = ?
      JOIN students s ON s.id = gs.student_id
      WHERE gs.active = 1
      ORDER BY u.full_name, s.last_name, s.first_name
    `, ['apoderado'])
  ]);
  res.setHeader('Cache-Control', 'private, no-store');
  res.render('admin-apoderados', {
    title: 'Gestión de apoderados',
    guardians: guardians.map((guardian) => ({
      ...guardian,
      active: Number(guardian.active),
      linked_student_count: Number(guardian.linked_student_count || 0)
    })),
    students,
    links
  });
});

app.post('/admin/apoderados', requireRole('admin'), async (req, res) => {
  const rut = String(req.body.rut || '').trim();
  const fullName = String(req.body.full_name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');

  if (!rut || !fullName || !email || !password) {
    setFlash(req, 'error', 'Completa RUT, nombre, correo y contraseña del apoderado.');
    return res.redirect('/admin/apoderados');
  }
  if (!validateRut(rut)) {
    setFlash(req, 'error', 'El RUT del apoderado no es válido.');
    return res.redirect('/admin/apoderados');
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    setFlash(req, 'error', 'El correo del apoderado no es válido.');
    return res.redirect('/admin/apoderados');
  }
  const existing = await get('SELECT id FROM users WHERE rut = ? OR email = ?', [rut, email]);
  if (existing) {
    setFlash(req, 'error', 'Ya existe un usuario con ese RUT o correo.');
    return res.redirect('/admin/apoderados');
  }

  try {
    const passwordHash = bcrypt.hashSync(password, 10);
    await withTransaction(async () => {
      const guardian = await run(
        'INSERT INTO users (rut, full_name, email, password_hash, role, active) VALUES (?, ?, ?, ?, ?, 1)',
        [rut, fullName, email, passwordHash, 'apoderado']
      );
      await logAudit(req.session.user.id, 'user', guardian.id, 'create', { role: 'apoderado', email });
    });
    setFlash(req, 'success', 'Apoderado registrado correctamente.');
  } catch (error) {
    setFlash(req, 'error', 'No se pudo registrar el apoderado: ' + error.message);
  }
  return res.redirect('/admin/apoderados');
});

app.post('/admin/apoderados/:id', requireRole('admin'), async (req, res) => {
  const guardianId = Number(req.params.id);
  const rut = String(req.body.rut || '').trim();
  const fullName = String(req.body.full_name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const active = req.body.active === '0' ? 0 : 1;

  if (!Number.isSafeInteger(guardianId) || guardianId <= 0 || !rut || !fullName || !email) {
    setFlash(req, 'error', 'Los datos del apoderado no son válidos.');
    return res.redirect('/admin/apoderados');
  }
  if (!validateRut(rut) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    setFlash(req, 'error', 'Verifica el RUT y el correo del apoderado.');
    return res.redirect('/admin/apoderados');
  }
  const guardian = await get('SELECT id FROM users WHERE id = ? AND role = ?', [guardianId, 'apoderado']);
  if (!guardian) {
    setFlash(req, 'error', 'No se encontró el apoderado seleccionado.');
    return res.redirect('/admin/apoderados');
  }
  const duplicate = await get(
    'SELECT id FROM users WHERE id <> ? AND (rut = ? OR email = ?)',
    [guardianId, rut, email]
  );
  if (duplicate) {
    setFlash(req, 'error', 'Otro usuario ya utiliza ese RUT o correo.');
    return res.redirect('/admin/apoderados');
  }

  try {
    await withTransaction(async () => {
      if (password) {
        await run(
          'UPDATE users SET rut = ?, full_name = ?, email = ?, active = ?, password_hash = ? WHERE id = ? AND role = ?',
          [rut, fullName, email, active, bcrypt.hashSync(password, 10), guardianId, 'apoderado']
        );
      } else {
        await run(
          'UPDATE users SET rut = ?, full_name = ?, email = ?, active = ? WHERE id = ? AND role = ?',
          [rut, fullName, email, active, guardianId, 'apoderado']
        );
      }
      await logAudit(req.session.user.id, 'user', guardianId, 'update', { role: 'apoderado', email, active });
    });
    setFlash(req, 'success', 'Información del apoderado actualizada.');
  } catch (error) {
    setFlash(req, 'error', 'No se pudo actualizar el apoderado: ' + error.message);
  }
  return res.redirect('/admin/apoderados');
});

app.post('/admin/apoderados/:id/vinculos', requireRole('admin'), async (req, res) => {
  const guardianId = Number(req.params.id);
  const studentId = Number(req.body.student_id);
  const relationship = String(req.body.relationship || '').trim().slice(0, 100);
  if (!Number.isSafeInteger(guardianId) || guardianId <= 0 || !Number.isSafeInteger(studentId) || studentId <= 0) {
    setFlash(req, 'error', 'Selecciona un apoderado y un estudiante válidos.');
    return res.redirect('/admin/apoderados');
  }

  const guardian = await get('SELECT id FROM users WHERE id = ? AND role = ?', [guardianId, 'apoderado']);
  const student = await get('SELECT id FROM students WHERE id = ?', [studentId]);
  if (!guardian || !student) {
    setFlash(req, 'error', 'El apoderado o el estudiante seleccionado no existe.');
    return res.redirect('/admin/apoderados');
  }

  try {
    await withTransaction(async () => {
      const existing = await get(
        'SELECT active FROM guardian_students WHERE guardian_user_id = ? AND student_id = ?',
        [guardianId, studentId]
      );
      if (existing && Number(existing.active) === 1) {
        throw new Error('El estudiante ya está vinculado a este apoderado.');
      }
      if (existing) {
        await run(`
          UPDATE guardian_students
          SET relationship = ?, active = 1, linked_by = ?, linked_at = CURRENT_TIMESTAMP,
            unlinked_by = NULL, unlinked_at = NULL
          WHERE guardian_user_id = ? AND student_id = ?
        `, [relationship || null, req.session.user.id, guardianId, studentId]);
      } else {
        await run(`
          INSERT INTO guardian_students
            (guardian_user_id, student_id, relationship, active, linked_by, linked_at)
          VALUES (?, ?, ?, 1, ?, CURRENT_TIMESTAMP)
        `, [guardianId, studentId, relationship || null, req.session.user.id]);
      }
      await logAudit(req.session.user.id, 'guardian_student', studentId, 'link', { guardianId, relationship });
    });
    setFlash(req, 'success', 'Estudiante vinculado correctamente.');
  } catch (error) {
    setFlash(req, 'error', 'No se pudo vincular el estudiante: ' + error.message);
  }
  return res.redirect('/admin/apoderados');
});

app.post('/admin/apoderados/:id/vinculos/:studentId/desactivar', requireRole('admin'), async (req, res) => {
  const guardianId = Number(req.params.id);
  const studentId = Number(req.params.studentId);
  if (!Number.isSafeInteger(guardianId) || guardianId <= 0 || !Number.isSafeInteger(studentId) || studentId <= 0) {
    setFlash(req, 'error', 'El vínculo seleccionado no es válido.');
    return res.redirect('/admin/apoderados');
  }
  try {
    const result = await withTransaction(async () => {
      const update = await run(`
        UPDATE guardian_students
        SET active = 0, unlinked_by = ?, unlinked_at = CURRENT_TIMESTAMP
        WHERE guardian_user_id = ? AND student_id = ? AND active = 1
      `, [req.session.user.id, guardianId, studentId]);
      if (update.changes) {
        await logAudit(req.session.user.id, 'guardian_student', studentId, 'unlink', { guardianId });
      }
      return update;
    });
    if (!result.changes) {
      setFlash(req, 'error', 'No existe un vínculo activo para desactivar.');
      return res.redirect('/admin/apoderados');
    }
    setFlash(req, 'success', 'Vínculo desactivado; el apoderado ya no puede consultar a este estudiante.');
  } catch (error) {
    setFlash(req, 'error', 'No se pudo desactivar el vínculo: ' + error.message);
  }
  return res.redirect('/admin/apoderados');
});

app.get('/admin/cursos', requireRole('admin'), async (req, res) => {
  const courses = await all(`
    SELECT c.*, u.full_name AS teacher_name,
      (SELECT COUNT(*) FROM enrollments e WHERE e.course_id = c.id AND e.status = 'activo') AS total_students
    FROM courses c
    LEFT JOIN users u ON u.id = c.teacher_id
    ORDER BY c.academic_year DESC, c.name
  `);
  const teachers = await all('SELECT * FROM users WHERE role = ? AND active = 1 ORDER BY full_name', ['profesor']);
  res.render('admin-cursos', { title: 'Gestión de cursos', courses, teachers });
});

app.post('/admin/cursos', requireRole('admin'), async (req, res) => {
  const { name, level, academic_year, teacher_id, status } = req.body;

  if (!name || !level || !academic_year) {
    setFlash(req, 'error', 'Debes completar nombre, nivel y año académico.');
    return res.redirect('/admin/cursos');
  }

  if (teacher_id) {
    const teacher = await get('SELECT id FROM users WHERE id = ? AND role = ?', [teacher_id, 'profesor']);
    if (!teacher) {
      setFlash(req, 'error', 'El profesor seleccionado no existe o no está habilitado.');
      return res.redirect('/admin/cursos');
    }
  }

  const course = await run('INSERT INTO courses (name, level, academic_year, teacher_id, status) VALUES (?, ?, ?, ?, ?)', [name, level, academic_year, teacher_id || null, status || 'activo']);
  await logAudit(req.session.user.id, 'course', course.id, 'create', { name, level, academic_year });
  setFlash(req, 'success', 'Curso creado correctamente.');
  return res.redirect('/admin/cursos');
});

app.get('/admin/matriculas', requireRole('admin'), async (req, res) => {
  const enrollments = await all(`
    SELECT e.*, s.first_name, s.last_name, s.rut, c.name as course_name, c.academic_year as course_year
    FROM enrollments e
    JOIN students s ON s.id = e.student_id
    JOIN courses c ON c.id = e.course_id
    ORDER BY e.academic_year DESC, c.name, s.last_name
  `);
  const students = await all('SELECT * FROM students WHERE status = ? ORDER BY last_name, first_name', ['activo']);
  const courses = await all('SELECT * FROM courses WHERE status = ? ORDER BY name', ['activo']);
  res.render('admin-matriculas', { title: 'Matrículas', enrollments, students, courses });
});

app.post('/admin/matriculas', requireRole('admin'), async (req, res) => {
  const { student_id, course_id, academic_year } = req.body;

  if (!student_id || !course_id || !academic_year) {
    setFlash(req, 'error', 'Debes seleccionar estudiante, curso y año académico.');
    return res.redirect('/admin/matriculas');
  }

  const student = await get('SELECT id FROM students WHERE id = ?', [student_id]);
  const course = await get('SELECT id FROM courses WHERE id = ?', [course_id]);

  if (!student || !course) {
    setFlash(req, 'error', 'El estudiante o el curso seleccionado no existe.');
    return res.redirect('/admin/matriculas');
  }

  const existing = await get('SELECT id FROM enrollments WHERE student_id = ? AND course_id = ? AND academic_year = ?', [student_id, course_id, academic_year]);
  if (existing) {
    setFlash(req, 'error', 'El estudiante ya está inscrito en ese curso para el período indicado.');
    return res.redirect('/admin/matriculas');
  }

  const enrollment = await run('INSERT INTO enrollments (student_id, course_id, academic_year, status) VALUES (?, ?, ?, ?)', [student_id, course_id, academic_year, 'activo']);
  await logAudit(req.session.user.id, 'enrollment', enrollment.id, 'create', { student_id, course_id, academic_year });
  setFlash(req, 'success', 'Matrícula creada correctamente.');
  return res.redirect('/admin/matriculas');
});

app.get('/profesor/asistencia', requireRole('profesor'), async (req, res) => {
  const courses = await all('SELECT * FROM courses WHERE teacher_id = ? ORDER BY name', [req.session.user.id]);
  const requestedCourseId = req.query.courseId === undefined
    ? (courses[0] ? courses[0].id : 0)
    : Number(req.query.courseId);
  const selectedCourse = courses.find((course) => course.id === requestedCourseId);

  if (req.query.courseId !== undefined && !selectedCourse) {
    setFlash(req, 'error', 'No tienes permisos para consultar asistencia de ese curso.');
    return res.redirect('/profesor/asistencia');
  }

  if (req.query.date !== undefined && !isValidDateInput(req.query.date)) {
    setFlash(req, 'error', 'La fecha seleccionada no es válida.');
    return res.redirect(selectedCourse ? `/profesor/asistencia?courseId=${selectedCourse.id}` : '/profesor/asistencia');
  }

  const courseId = selectedCourse ? selectedCourse.id : 0;
  const attendanceDate = req.query.date || toDateInput(new Date());

  let students = [];
  const existing = {};

  if (courseId) {
    students = await all(`
      SELECT s.*, e.id AS enrollment_id
      FROM enrollments e
      JOIN students s ON s.id = e.student_id
      WHERE e.course_id = ? AND e.status = 'activo' AND s.status = 'activo'
      ORDER BY s.last_name, s.first_name
    `, [courseId]);

    const attendanceRows = await all('SELECT student_id, status, observation FROM attendance WHERE course_id = ? AND attendance_date = ?', [courseId, attendanceDate]);
    attendanceRows.forEach((row) => {
      existing[row.student_id] = row;
    });
  }

  res.render('attendance-mark', {
    title: 'Registrar asistencia',
    courses,
    selectedCourseId: courseId,
    selectedDate: attendanceDate,
    students,
    existing
  });
});

app.post('/profesor/asistencia', requireRole('profesor'), async (req, res) => {
  const { course_id, attendance_date } = req.body;
  const courseId = Number(course_id);

  if (!Number.isInteger(courseId) || courseId <= 0 || !isValidDateInput(attendance_date)) {
    setFlash(req, 'error', 'Debes seleccionar un curso y una fecha válida para guardar la asistencia.');
    return res.redirect('/profesor/asistencia');
  }

  const course = await get('SELECT * FROM courses WHERE id = ? AND teacher_id = ?', [courseId, req.session.user.id]);
  if (!course) {
    setFlash(req, 'error', 'No tienes permisos para registrar asistencia en ese curso.');
    return res.redirect('/profesor/asistencia');
  }

  const studentIds = Object.keys(req.body)
    .filter((key) => key.startsWith('status_'))
    .map((key) => Number(key.slice('status_'.length)));

  if (!studentIds.length || studentIds.some((studentId) => !Number.isInteger(studentId) || studentId <= 0)) {
    setFlash(req, 'error', 'No hay registros de asistencia para guardar.');
    return res.redirect(`/profesor/asistencia?courseId=${courseId}&date=${attendance_date}`);
  }

  try {
    await withTransaction(async () => {
      for (const studentId of studentIds) {
        const status = req.body[`status_${studentId}`];
        const observation = req.body[`observation_${studentId}`] || '';

        if (!status || !statuses.includes(status)) {
          throw new Error('Falta un estado obligatorio para un estudiante.');
        }

        const enrollment = await get(`
          SELECT e.id
          FROM enrollments e
          JOIN students s ON s.id = e.student_id
          WHERE e.student_id = ? AND e.course_id = ? AND e.status = ? AND s.status = ?
        `, [studentId, courseId, 'activo', 'activo']);
        if (!enrollment) {
          throw new Error('Uno de los estudiantes no está inscrito en el curso.');
        }

        const existing = await get('SELECT id FROM attendance WHERE student_id = ? AND course_id = ? AND attendance_date = ?', [studentId, courseId, attendance_date]);
        if (existing) {
          await run(
            'UPDATE attendance SET status = ?, observation = ?, recorded_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
            [status, observation, req.session.user.id, existing.id]
          );
          await logAudit(req.session.user.id, 'attendance', existing.id, 'update', { studentId, courseId, status, observation, date: attendance_date });
        } else {
          const entry = await run(
            'INSERT INTO attendance (student_id, course_id, attendance_date, status, observation, recorded_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
            [studentId, courseId, attendance_date, status, observation, req.session.user.id]
          );
          await logAudit(req.session.user.id, 'attendance', entry.id, 'create', { studentId, courseId, status, observation, date: attendance_date });
        }
      }

      for (const studentId of new Set(studentIds)) {
        await reconcileAttendanceAlerts({
          studentId,
          courseId: course.id,
          academicYear: course.academic_year,
          db: { all, get, run }
        });
      }
    });

    setFlash(req, 'success', 'Asistencia guardada correctamente.');
    return res.redirect(`/profesor/asistencia?courseId=${courseId}&date=${attendance_date}`);
  } catch (error) {
    setFlash(req, 'error', 'No se pudo guardar la asistencia: ' + error.message);
    return res.redirect(`/profesor/asistencia?courseId=${courseId}&date=${attendance_date}`);
  }
});

app.get('/historial', requireAuth, async (req, res) => {
  const user = req.session.user;
  if (user.role === 'apoderado') return res.redirect('/dashboard');
  const hasCourseId = req.query.courseId !== undefined && req.query.courseId !== '';
  const courseId = hasCourseId && typeof req.query.courseId === 'string'
    ? Number(req.query.courseId)
    : null;
  if (hasCourseId && (!Number.isSafeInteger(courseId) || courseId <= 0)) {
    return res.status(400).send('El identificador del curso no es válido.');
  }
  const status = req.query.status || '';
  const dateFrom = req.query.dateFrom || '';
  const dateTo = req.query.dateTo || '';

  let student = null;
  let allowedCourses = [];
  let studentId = null;

  if (user.role === 'estudiante') {
    student = await get('SELECT * FROM students WHERE email = ? OR rut = ?', [user.email, user.rut]);
    studentId = student ? student.id : null;
  }

  if (user.role === 'profesor') {
    allowedCourses = await all('SELECT * FROM courses WHERE teacher_id = ? ORDER BY name', [user.id]);
  }

  if (user.role === 'admin') {
    allowedCourses = await all('SELECT * FROM courses ORDER BY name');
  }

  let sql = `
    SELECT a.*, s.first_name, s.last_name, s.rut, c.name as course_name, u.full_name as recorded_by_name
    FROM attendance a
    JOIN students s ON s.id = a.student_id
    JOIN courses c ON c.id = a.course_id
    JOIN users u ON u.id = a.recorded_by
    WHERE 1 = 1
  `;

  const params = [];

  if (user.role === 'estudiante') {
    params.push(studentId);
    sql += ' AND a.student_id = ?';
  }

  if (user.role === 'profesor') {
    if (courseId) {
      if (!allowedCourses.some(course => Number(course.id) === courseId)) {
        return res.status(403).send('No tienes permiso para consultar este curso.');
      }
      params.push(courseId);
      sql += ' AND a.course_id = ?';
    } else {
      const placeholders = allowedCourses.map(() => '?').join(',');
      if (allowedCourses.length) {
        sql += ` AND a.course_id IN (${placeholders})`;
        allowedCourses.forEach(course => params.push(course.id));
      } else {
        sql += ' AND 1 = 0';
      }
    }
  }

  if (user.role === 'admin' && courseId) {
    params.push(courseId);
    sql += ' AND a.course_id = ?';
  }

  if (status) {
    params.push(status);
    sql += ' AND a.status = ?';
  }

  if (dateFrom) {
    params.push(dateFrom);
    sql += ' AND a.attendance_date >= ?';
  }

  if (dateTo) {
    params.push(dateTo);
    sql += ' AND a.attendance_date <= ?';
  }

  sql += ' ORDER BY a.attendance_date DESC, s.last_name, s.first_name';

  const records = await all(sql, params);
  res.render('student-history', {
    title: 'Historial de asistencia',
    records,
    allowedCourses,
    courseId,
    status,
    dateFrom,
    dateTo,
    student
  });
});

app.get('/apoderado/estudiantes/:studentId', requireRole('apoderado'), async (req, res) => {
  const studentId = Number(req.params.studentId);
  if (!Number.isSafeInteger(studentId) || studentId <= 0) {
    return res.status(404).send('Estudiante no encontrado.');
  }
  const student = await getGuardianStudent(get, req.session.user.id, studentId);
  if (!student) return res.status(404).send('Estudiante no encontrado.');

  let dateFilters;
  try {
    dateFilters = parseGuardianDateFilters(req.query);
  } catch (error) {
    return res.status(error.statusCode || 400).send(error.message);
  }
  const statusFilter = req.query.status || '';
  if (statusFilter && !statuses.includes(statusFilter)) {
    return res.status(400).send('El estado de asistencia no es válido.');
  }

  const [courses, records, alerts] = await Promise.all([
    getGuardianStudentCourses(all, req.session.user.id, studentId),
    getGuardianAttendanceRows(all, req.session.user.id, studentId, dateFilters),
    getGuardianAlerts(all, req.session.user.id, { studentId })
  ]);
  const summary = summarizeGuardianAttendance(records);
  const visibleRecords = statusFilter
    ? records.filter((record) => record.status === statusFilter)
    : records;
  res.setHeader('Cache-Control', 'private, no-store');
  return res.render('apoderado-estudiante', {
    title: `Asistencia de ${student.first_name} ${student.last_name}`,
    student,
    courses,
    records: visibleRecords,
    summary,
    alerts,
    statusFilter,
    ...dateFilters
  });
});

app.post('/apoderado/perfil', requireRole('apoderado'), async (req, res) => {
  const rut = String(req.body.rut || '').trim();
  const fullName = String(req.body.full_name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');

  if (!rut || !fullName || !email || !validateRut(rut) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    setFlash(req, 'error', 'Verifica el RUT, nombre y correo ingresados.');
    return res.redirect('/dashboard#perfil');
  }
  const duplicate = await get(
    'SELECT id FROM users WHERE id <> ? AND (rut = ? OR email = ?)',
    [req.session.user.id, rut, email]
  );
  if (duplicate) {
    setFlash(req, 'error', 'Otro usuario ya utiliza ese RUT o correo.');
    return res.redirect('/dashboard#perfil');
  }

  try {
    const updatesPassword = password.length > 0;
    await withTransaction(async () => {
      if (updatesPassword) {
        await run(
          'UPDATE users SET rut = ?, full_name = ?, email = ?, password_hash = ? WHERE id = ? AND role = ?',
          [rut, fullName, email, bcrypt.hashSync(password, 10), req.session.user.id, 'apoderado']
        );
      } else {
        await run(
          'UPDATE users SET rut = ?, full_name = ?, email = ? WHERE id = ? AND role = ?',
          [rut, fullName, email, req.session.user.id, 'apoderado']
        );
      }
      await logAudit(req.session.user.id, 'user', req.session.user.id, 'update_profile', { email });
    });
    req.session.user = { ...req.session.user, rut, full_name: fullName, email };
    setFlash(req, 'success', 'Tus datos personales se actualizaron correctamente.');
  } catch (error) {
    setFlash(req, 'error', 'No se pudo actualizar tu perfil: ' + error.message);
  }
  return res.redirect('/dashboard#perfil');
});

app.get('/apoderado/alertas', requireRole('apoderado'), async (req, res) => {
  const studentId = req.query.studentId ? Number(req.query.studentId) : null;
  if (req.query.studentId && (!Number.isSafeInteger(studentId) || studentId <= 0)) {
    return res.status(400).send('El estudiante seleccionado no es válido.');
  }
  if (studentId) {
    const linkedStudent = await getGuardianStudent(get, req.session.user.id, studentId);
    if (!linkedStudent) return res.status(404).send('Estudiante no encontrado.');
  }
  if (req.query.status && !alertStatuses.includes(req.query.status)) {
    return res.status(400).send('El estado de alerta no es válido.');
  }
  const statusFilter = alertStatuses.includes(req.query.status) ? req.query.status : '';
  const [students, alerts] = await Promise.all([
    getGuardianStudents(all, req.session.user.id),
    getGuardianAlerts(all, req.session.user.id, { studentId, status: statusFilter })
  ]);
  res.setHeader('Cache-Control', 'private, no-store');
  return res.render('apoderado-alertas', {
    title: 'Alertas de mis estudiantes',
    students,
    alerts,
    studentId,
    statusFilter
  });
});

const reportTypeOptions = {
  student: 'Individual por estudiante',
  course: 'Por curso',
  period: 'Asistencia por período',
  enrollments: 'Matrículas',
  incidents: 'Atrasos e inasistencias'
};

async function getReportOptions(user) {
  const courses = user.role === 'admin'
    ? await all('SELECT * FROM courses ORDER BY name, academic_year')
    : await all('SELECT * FROM courses WHERE teacher_id = ? ORDER BY name, academic_year', [user.id]);
  const students = user.role === 'admin'
    ? await all('SELECT id, first_name, last_name, rut FROM students ORDER BY last_name, first_name')
    : await all(`
      SELECT DISTINCT s.id, s.first_name, s.last_name, s.rut
      FROM students s
      JOIN enrollments e ON e.student_id = s.id
      JOIN courses c ON c.id = e.course_id
      WHERE c.teacher_id = ?
      ORDER BY s.last_name, s.first_name
    `, [user.id]);
  return { courses, students };
}

function reportFiltersFromRequest(req, type) {
  if (!Object.prototype.hasOwnProperty.call(REPORT_TYPES, type)) {
    const error = new Error('Selecciona un tipo de informe válido.');
    error.statusCode = 400;
    throw error;
  }
  return parseReportFilters(req.query, type);
}

app.get('/reportes', requireReportAccess, async (req, res, next) => {
  try {
    const user = req.session.user;
    const options = await getReportOptions(user);
    const requestedType = typeof req.query.type === 'string' ? req.query.type : 'course';
    const reportType = Object.prototype.hasOwnProperty.call(REPORT_TYPES, requestedType) ? requestedType : 'course';
    const reportError = Object.prototype.hasOwnProperty.call(REPORT_TYPES, requestedType)
      ? null
      : 'Selecciona un tipo de informe válido.';
    const selectedCourseId = req.query.courseId
      ? Number(req.query.courseId)
      : (reportType === 'course' && options.courses[0] ? options.courses[0].id : null);
    const filters = parseReportFilters({
      ...req.query,
      courseId: selectedCourseId === null ? '' : String(selectedCourseId)
    }, reportType);
    let report = null;
    let validationMessage = reportError;

    if (!validationMessage) {
      try {
        report = await buildReport({
          all,
          get,
          user,
          type: reportType,
          filters,
          establishmentName: process.env.ESTABLISHMENT_NAME || ''
        });
      } catch (error) {
        if (!error.statusCode) throw error;
        validationMessage = error.message;
      }
    }

    res.setHeader('Cache-Control', 'private, no-store');
    res.render('course-report', {
      title: 'Informes',
      courses: options.courses,
      students: options.students,
      reportTypes: reportTypeOptions,
      selectedCourseId,
      selectedStudentId: filters.studentId,
      reportType,
      dateFrom: filters.dateFrom,
      dateTo: filters.dateTo,
      report,
      reportError: validationMessage
    });
  } catch (error) {
    next(error);
  }
});

app.get('/reportes/descargar/:format', requireReportAccess, async (req, res, next) => {
  try {
    const { format } = req.params;
    if (!['pdf', 'excel'].includes(format)) {
      return res.status(400).send('Formato de informe no válido.');
    }
    const type = typeof req.query.type === 'string' ? req.query.type : '';
    const filters = reportFiltersFromRequest(req, type);
    const report = await buildReport({
      all,
      get,
      user: req.session.user,
      type,
      filters,
      establishmentName: process.env.ESTABLISHMENT_NAME || ''
    });
    const isPdf = format === 'pdf';
    const data = isPdf ? await generatePdf(report) : await generateExcel(report);
    const filename = reportFilename(report, isPdf ? 'pdf' : 'xlsx');
    res.setHeader('Content-Type', isPdf ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.send(data);
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).send(error.message);
    next(error);
  }
});

app.use((req, res) => {
  res.status(404).send('Página no encontrada');
});

async function startApp() {
  if (usesSupabase) {
    await pool.query('SELECT 1');
    console.log(`Conectado a Supabase (proyecto ${process.env.SUPABASE_PROJECT_ID || 'configurado'}).`);
  } else {
    await get('SELECT 1');
    console.log(`Usando base de datos SQLite local: ${sqlitePath}`);
  }

  await ensureSchema();
  await seedDemoUsers();
  await reconcileAllAttendanceAlerts();
  app.listen(PORT, () => {
    console.log(`EduControl escuchando en http://localhost:${PORT}`);
  });
}

startApp().catch((error) => {
  console.error('Error al inicializar la app:', error);
  process.exit(1);
});
