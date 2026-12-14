const crypto = require('crypto');

const SYNC_ENTITIES = new Set(['users', 'students', 'courses', 'enrollments', 'attendance', 'guardian_students']);
const WRITE_ENTITIES = new Set(['student', 'professor', 'course', 'enrollment', 'attendance']);

class SyncError extends Error {
  constructor(statusCode, code, message, details = null) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function createToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function parseId(value, label) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new SyncError(400, 'invalid_id', `El identificador de ${label} no es válido.`);
  }
  return parsed;
}

function parseVersion(value) {
  if (value === undefined || value === null || value === '') return 0;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new SyncError(400, 'invalid_version', 'La versión base de sincronización no es válida.');
  }
  return parsed;
}

function isUuid(value) {
  return typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function idFromUser(user) {
  return parseId(user.id, 'usuario');
}

function versionExpression(entity, alias) {
  return `(SELECT COALESCE(MAX(sc.id), 0) FROM sync_change_log sc WHERE sc.entity_type = '${entity}' AND sc.record_id = ${alias}.id) AS sync_version`;
}

async function buildSnapshot(db, user) {
  const userId = idFromUser(user);
  const params = [];
  let studentScope = '';
  let courseScope = '';
  let enrollmentScope = '';
  let attendanceScope = '';
  let userScope = '';
  let guardianScope = '';

  if (user.role === 'profesor') {
    studentScope = `WHERE EXISTS (
      SELECT 1 FROM enrollments e JOIN courses c ON c.id = e.course_id
      WHERE e.student_id = s.id AND c.teacher_id = ? AND e.status = 'activo'
    )`;
    courseScope = 'WHERE c.teacher_id = ?';
    enrollmentScope = 'WHERE EXISTS (SELECT 1 FROM courses c WHERE c.id = e.course_id AND c.teacher_id = ?)';
    attendanceScope = 'WHERE EXISTS (SELECT 1 FROM courses c WHERE c.id = a.course_id AND c.teacher_id = ?)';
    userScope = 'WHERE u.id = ?';
    guardianScope = 'WHERE 1 = 0';
    params.push(userId, userId, userId, userId, userId);
  } else if (user.role === 'estudiante') {
    studentScope = 'WHERE s.email = ? OR s.rut = ?';
    courseScope = `WHERE EXISTS (
      SELECT 1 FROM enrollments e JOIN students s ON s.id = e.student_id
      WHERE e.course_id = c.id AND (s.email = ? OR s.rut = ?)
    )`;
    enrollmentScope = `WHERE EXISTS (
      SELECT 1 FROM students s WHERE s.id = e.student_id AND (s.email = ? OR s.rut = ?)
    )`;
    attendanceScope = `WHERE EXISTS (
      SELECT 1 FROM students s WHERE s.id = a.student_id AND (s.email = ? OR s.rut = ?)
    )`;
    userScope = 'WHERE u.id = ?';
    guardianScope = 'WHERE 1 = 0';
    params.push(user.email, user.rut, user.email, user.rut, user.email, user.rut, user.email, user.rut, userId);
  } else if (user.role === 'apoderado') {
    studentScope = `WHERE EXISTS (
      SELECT 1 FROM guardian_students gs
      WHERE gs.student_id = s.id AND gs.guardian_user_id = ? AND gs.active = 1
    )`;
    courseScope = `WHERE EXISTS (
      SELECT 1 FROM enrollments e JOIN guardian_students gs ON gs.student_id = e.student_id
      WHERE e.course_id = c.id AND gs.guardian_user_id = ? AND gs.active = 1
    )`;
    enrollmentScope = `WHERE EXISTS (
      SELECT 1 FROM guardian_students gs
      WHERE gs.student_id = e.student_id AND gs.guardian_user_id = ? AND gs.active = 1
    )`;
    attendanceScope = `WHERE EXISTS (
      SELECT 1 FROM guardian_students gs
      WHERE gs.student_id = a.student_id AND gs.guardian_user_id = ? AND gs.active = 1
    )`;
    userScope = 'WHERE u.id = ?';
    guardianScope = 'WHERE gs.guardian_user_id = ? AND gs.active = 1';
    params.push(userId, userId, userId, userId, userId, userId);
  } else if (user.role === 'admin') {
    userScope = '';
    guardianScope = '';
  } else {
    throw new SyncError(403, 'role_forbidden', 'El perfil no tiene acceso a la sincronización.');
  }

  const usersParams = user.role === 'admin' ? [] : [userId];
  const [users, students, courses, enrollments, attendance, guardianLinks, cursorRow] = await Promise.all([
    db.all(`
      SELECT u.id, u.rut, u.full_name, u.email, u.role, u.active, u.created_at,
        ${versionExpression('users', 'u')}
      FROM users u
      ${userScope}
      ORDER BY u.id
    `, usersParams),
    db.all(`
      SELECT s.*, ${versionExpression('students', 's')}
      FROM students s
      ${studentScope}
      ORDER BY s.id
    `, user.role === 'admin' ? [] : params.slice(0, user.role === 'profesor' ? 1 : user.role === 'estudiante' ? 2 : 1)),
    db.all(`
      SELECT c.*, ${versionExpression('courses', 'c')}
      FROM courses c
      ${courseScope}
      ORDER BY c.id
    `, user.role === 'admin' ? [] : params.slice(user.role === 'profesor' ? 1 : user.role === 'estudiante' ? 2 : 1, user.role === 'profesor' ? 2 : user.role === 'estudiante' ? 4 : 2)),
    db.all(`
      SELECT e.*, ${versionExpression('enrollments', 'e')}
      FROM enrollments e
      ${enrollmentScope}
      ORDER BY e.id
    `, user.role === 'admin' ? [] : params.slice(user.role === 'profesor' ? 2 : user.role === 'estudiante' ? 4 : 2, user.role === 'profesor' ? 3 : user.role === 'estudiante' ? 6 : 3)),
    db.all(`
      SELECT a.*, ${versionExpression('attendance', 'a')}
      FROM attendance a
      ${attendanceScope}
      ORDER BY a.id
    `, user.role === 'admin' ? [] : params.slice(user.role === 'profesor' ? 3 : user.role === 'estudiante' ? 6 : 3, user.role === 'profesor' ? 4 : user.role === 'estudiante' ? 8 : 4)),
    db.all(`
      SELECT gs.*, ${versionExpression('guardian_students', 'gs')}
      FROM guardian_students gs
      ${guardianScope}
      ORDER BY gs.id
    `, user.role === 'admin' ? [] : user.role === 'apoderado' ? [userId] : []),
    db.get('SELECT COALESCE(MAX(id), 0) AS cursor FROM sync_change_log')
  ]);

  return {
    cursor: Number(cursorRow.cursor || 0),
    records: { users, students, courses, enrollments, attendance, guardian_students: guardianLinks }
  };
}

async function pullChanges(db, user, cursorValue, limitValue = 500) {
  const cursor = parseVersion(cursorValue);
  const limit = Math.min(1000, Math.max(1, Number(limitValue) || 500));
  const snapshot = await buildSnapshot(db, user);
  if (cursor === 0) return { full: true, ...snapshot };

  const changes = await db.all(`
    SELECT id, entity_type, record_id, operation
    FROM sync_change_log
    WHERE id > ?
    ORDER BY id
    LIMIT ?
  `, [cursor, limit]);
  const recordMaps = new Map();
  for (const entity of SYNC_ENTITIES) {
    recordMaps.set(entity, new Map((snapshot.records[entity] || []).map((row) => [Number(row.id), row])));
  }

  const latest = new Map();
  for (const change of changes) {
    if (!SYNC_ENTITIES.has(change.entity_type)) continue;
    latest.set(`${change.entity_type}:${change.record_id}`, change);
  }

  const records = [];
  for (const change of latest.values()) {
    const row = recordMaps.get(change.entity_type).get(Number(change.record_id));
    if (change.operation === 'delete' || !row) {
      records.push({
        entity: change.entity_type,
        action: 'delete',
        remote_id: Number(change.record_id),
        version: Number(change.id)
      });
    } else {
      records.push({
        entity: change.entity_type,
        action: 'upsert',
        remote_id: Number(change.record_id),
        version: Number(row.sync_version || change.id),
        record: row
      });
    }
  }
  const nextCursor = changes.length === limit
    ? Number(changes[changes.length - 1].id)
    : snapshot.cursor;
  return { full: false, cursor: nextCursor, changes: records };
}

async function currentVersion(db, entity, recordId) {
  const row = await db.get(
    'SELECT COALESCE(MAX(id), 0) AS version FROM sync_change_log WHERE entity_type = ? AND record_id = ?',
    [entity, recordId]
  );
  return Number(row.version || 0);
}

function conflict(message, current, version) {
  throw new SyncError(409, 'conflict', message, { current, version });
}

function requireRole(user, roles) {
  if (!roles.includes(user.role)) {
    throw new SyncError(403, 'forbidden', 'No tienes permiso para sincronizar este tipo de registro.');
  }
}

function requiredText(value, label, maxLength = 200) {
  const text = String(value || '').trim();
  if (!text || text.length > maxLength) {
    throw new SyncError(400, 'invalid_data', `El campo ${label} no es válido.`);
  }
  return text;
}

function validateAttendanceStatus(status) {
  if (!['Presente', 'Ausente', 'Atrasado', 'Justificado'].includes(status)) {
    throw new SyncError(400, 'invalid_status', 'El estado de asistencia no es válido.');
  }
}

function validRut(value) {
  const clean = String(value || '').trim().toUpperCase().replace(/[-\s.]/g, '');
  if (!/^[0-9]{7,8}[0-9K]$/.test(clean)) return false;
  const body = clean.slice(0, -1);
  let sum = 0;
  let multiplier = 2;
  for (let index = body.length - 1; index >= 0; index--) {
    sum += Number(body[index]) * multiplier;
    multiplier = multiplier === 7 ? 2 : multiplier + 1;
  }
  const remainder = 11 - (sum % 11);
  const expected = remainder === 11 ? '0' : remainder === 10 ? 'K' : String(remainder);
  return expected === clean.slice(-1);
}

function validIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

async function currentRecord(db, entityType, recordId) {
  const tableByEntity = {
    professor: 'users',
    student: 'students',
    course: 'courses',
    enrollment: 'enrollments',
    attendance: 'attendance'
  };
  const table = tableByEntity[entityType];
  if (!table) return null;
  const columns = table === 'users'
    ? 'id, rut, full_name, email, role, active, created_at'
    : '*';
  return db.get(`SELECT ${columns} FROM ${table} WHERE id = ?`, [recordId]);
}

async function verifyBaseVersion(db, operation, entityType, recordId) {
  const baseVersion = parseVersion(operation.base_version);
  const version = await currentVersion(db, entityType, recordId);
  if (version !== baseVersion) {
    conflict('El registro cambió desde la última sincronización.', await currentRecord(db, entityType, recordId), version);
  }
}

async function applyOperation({
  db,
  withTransaction,
  logAudit,
  reconcileAttendanceAlerts,
  bcrypt,
  user,
  operation
}) {
  if (!operation || typeof operation !== 'object' || Array.isArray(operation)) {
    throw new SyncError(400, 'invalid_operation', 'La operación de sincronización no es válida.');
  }
  const operationId = operation.operation_id;
  if (!isUuid(operationId)) {
    throw new SyncError(400, 'invalid_operation_id', 'La operación no tiene un identificador idempotente válido.');
  }
  const entityType = operation.entity_type;
  if (!WRITE_ENTITIES.has(entityType) || operation.action !== 'upsert') {
    throw new SyncError(400, 'unsupported_operation', 'La operación solicitada no está permitida.');
  }
  if (!operation.payload || typeof operation.payload !== 'object' || Array.isArray(operation.payload)) {
    throw new SyncError(400, 'invalid_payload', 'Los datos de sincronización no son válidos.');
  }

  const actorId = idFromUser(user);
  const result = await withTransaction(async () => {
    const previous = await db.get('SELECT user_id, result_json FROM sync_operations WHERE operation_id = ?', [operationId]);
    if (previous) {
      if (Number(previous.user_id) !== actorId) {
        throw new SyncError(403, 'operation_owner_mismatch', 'La operación pertenece a otra cuenta.');
      }
      return JSON.parse(previous.result_json);
    }

    const payload = operation.payload;
    let remoteId = operation.remote_id ? parseId(operation.remote_id, 'registro') : null;
    let recordId;
    const canonicalTypeByEntity = {
      professor: 'users',
      student: 'students',
      course: 'courses',
      enrollment: 'enrollments',
      attendance: 'attendance'
    };
    const canonicalType = canonicalTypeByEntity[entityType];

    if (entityType === 'student') {
      requireRole(user, ['admin']);
      const rut = requiredText(payload.rut, 'RUT', 20);
      if (!validRut(rut)) throw new SyncError(400, 'invalid_rut', 'El RUT del estudiante no es válido.');
      const firstName = requiredText(payload.first_name, 'nombres');
      const lastName = requiredText(payload.last_name, 'apellidos');
      const inscriptionDate = requiredText(payload.inscription_date, 'fecha de inscripción', 10);
      if (!validIsoDate(inscriptionDate)) throw new SyncError(400, 'invalid_date', 'La fecha de inscripción no es válida.');
      if (payload.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(payload.email))) {
        throw new SyncError(400, 'invalid_email', 'El correo del estudiante no es válido.');
      }
      const status = payload.status || 'activo';
      if (!['activo', 'inactivo'].includes(status)) throw new SyncError(400, 'invalid_status', 'El estado del estudiante no es válido.');
      if (remoteId) {
        const current = await db.get('SELECT * FROM students WHERE id = ?', [remoteId]);
        if (!current) throw new SyncError(404, 'not_found', 'No se encontró el estudiante.');
        await verifyBaseVersion(db, operation, 'students', remoteId);
        const duplicate = await db.get('SELECT id FROM students WHERE rut = ? AND id <> ?', [rut, remoteId]);
        if (duplicate) conflict('Otro estudiante ya utiliza ese RUT.', current, await currentVersion(db, 'students', remoteId));
        await db.run(
          'UPDATE students SET rut = ?, first_name = ?, last_name = ?, email = ?, status = ?, inscription_date = ? WHERE id = ?',
          [rut, firstName, lastName, payload.email || null, status, inscriptionDate, remoteId]
        );
        recordId = remoteId;
      } else {
        const existing = await db.get('SELECT * FROM students WHERE rut = ?', [rut]);
        if (existing) {
          if (existing.first_name !== firstName || existing.last_name !== lastName) {
            conflict('Ya existe un estudiante con ese RUT y datos distintos.', existing, await currentVersion(db, 'students', existing.id));
          }
          recordId = Number(existing.id);
        } else {
          const created = await db.run(
            'INSERT INTO students (rut, first_name, last_name, email, status, inscription_date) VALUES (?, ?, ?, ?, ?, ?)',
            [rut, firstName, lastName, payload.email || null, status, inscriptionDate]
          );
          recordId = Number(created.id);
        }
      }
    } else if (entityType === 'professor') {
      requireRole(user, ['admin']);
      const rut = requiredText(payload.rut, 'RUT', 20);
      if (!validRut(rut)) throw new SyncError(400, 'invalid_rut', 'El RUT del profesor no es válido.');
      const fullName = requiredText(payload.full_name, 'nombre');
      const email = requiredText(payload.email, 'correo').toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new SyncError(400, 'invalid_email', 'El correo del profesor no es válido.');
      if (remoteId) {
        const current = await db.get('SELECT id, rut, full_name, email, role, active, created_at FROM users WHERE id = ? AND role = ?', [remoteId, 'profesor']);
        if (!current) throw new SyncError(404, 'not_found', 'No se encontró el profesor.');
        await verifyBaseVersion(db, operation, 'users', remoteId);
        const duplicate = await db.get('SELECT id FROM users WHERE (rut = ? OR lower(email) = lower(?)) AND id <> ?', [rut, email, remoteId]);
        if (duplicate) conflict('Otro usuario ya utiliza ese RUT o correo.', current, await currentVersion(db, 'users', remoteId));
        if (payload.password) {
          await db.run(
            'UPDATE users SET rut = ?, full_name = ?, email = ?, password_hash = ? WHERE id = ?',
            [rut, fullName, email, bcrypt.hashSync(String(payload.password), 10), remoteId]
          );
        } else {
          await db.run('UPDATE users SET rut = ?, full_name = ?, email = ? WHERE id = ?', [rut, fullName, email, remoteId]);
        }
        recordId = remoteId;
      } else {
        const existing = await db.get('SELECT * FROM users WHERE rut = ? OR lower(email) = lower(?)', [rut, email]);
        if (existing) {
          if (existing.role !== 'profesor' || existing.full_name !== fullName) {
            conflict('Ya existe un usuario con ese RUT o correo y datos distintos.', {
              id: existing.id, rut: existing.rut, full_name: existing.full_name, email: existing.email, role: existing.role
            }, await currentVersion(db, 'users', existing.id));
          }
          recordId = Number(existing.id);
        } else {
          const password = requiredText(payload.password, 'contraseña', 256);
          const created = await db.run(
            'INSERT INTO users (rut, full_name, email, password_hash, role, active) VALUES (?, ?, ?, ?, ?, 1)',
            [rut, fullName, email, bcrypt.hashSync(password, 10), 'profesor']
          );
          recordId = Number(created.id);
        }
      }
    } else if (entityType === 'course') {
      requireRole(user, ['admin']);
      const name = requiredText(payload.name, 'nombre del curso');
      const level = requiredText(payload.level, 'nivel');
      const academicYear = requiredText(payload.academic_year, 'año académico', 20);
      const teacherId = payload.teacher_id ? parseId(payload.teacher_id, 'profesor') : null;
      const status = payload.status || 'activo';
      if (!['activo', 'inactivo'].includes(status)) throw new SyncError(400, 'invalid_status', 'El estado del curso no es válido.');
      if (teacherId) {
        const teacher = await db.get('SELECT id FROM users WHERE id = ? AND role = ?', [teacherId, 'profesor']);
        if (!teacher) throw new SyncError(400, 'invalid_teacher', 'El profesor seleccionado no existe.');
      }
      if (remoteId) {
        const current = await db.get('SELECT * FROM courses WHERE id = ?', [remoteId]);
        if (!current) throw new SyncError(404, 'not_found', 'No se encontró el curso.');
        await verifyBaseVersion(db, operation, 'courses', remoteId);
        await db.run(
          'UPDATE courses SET name = ?, level = ?, academic_year = ?, teacher_id = ?, status = ? WHERE id = ?',
          [name, level, academicYear, teacherId, status, remoteId]
        );
        recordId = remoteId;
      } else {
        const matches = await db.all(
          'SELECT * FROM courses WHERE name = ? AND level = ? AND academic_year = ? AND COALESCE(teacher_id, 0) = COALESCE(?, 0)',
          [name, level, academicYear, teacherId]
        );
        if (matches.length > 1) conflict('Hay cursos coincidentes que requieren revisión manual.', matches, 0);
        if (matches.length === 1) {
          const existing = matches[0];
          if (existing.status !== status) {
            conflict('El curso coincidente tiene un estado distinto.', existing, await currentVersion(db, 'courses', existing.id));
          }
          recordId = Number(existing.id);
        } else {
          const created = await db.run(
            'INSERT INTO courses (name, level, academic_year, teacher_id, status) VALUES (?, ?, ?, ?, ?)',
            [name, level, academicYear, teacherId, status]
          );
          recordId = Number(created.id);
        }
      }
    } else if (entityType === 'enrollment') {
      requireRole(user, ['admin']);
      const studentId = parseId(payload.student_id, 'estudiante');
      const courseId = parseId(payload.course_id, 'curso');
      const academicYear = requiredText(payload.academic_year, 'año académico', 20);
      const status = payload.status || 'activo';
      if (!['activo', 'inactivo'].includes(status)) throw new SyncError(400, 'invalid_status', 'El estado de matrícula no es válido.');
      const [student, course] = await Promise.all([
        db.get('SELECT id FROM students WHERE id = ?', [studentId]),
        db.get('SELECT id FROM courses WHERE id = ?', [courseId])
      ]);
      if (!student || !course) throw new SyncError(400, 'invalid_relation', 'El estudiante o curso no existe.');
      if (remoteId) {
        const current = await db.get('SELECT * FROM enrollments WHERE id = ?', [remoteId]);
        if (!current) throw new SyncError(404, 'not_found', 'No se encontró la matrícula.');
        await verifyBaseVersion(db, operation, 'enrollments', remoteId);
        await db.run('UPDATE enrollments SET status = ? WHERE id = ?', [status, remoteId]);
        recordId = remoteId;
      } else {
        const existing = await db.get(
          'SELECT * FROM enrollments WHERE student_id = ? AND course_id = ? AND academic_year = ?',
          [studentId, courseId, academicYear]
        );
        if (existing) {
          if (existing.status !== status) conflict('La matrícula existente cambió; requiere revisión.', existing, await currentVersion(db, 'enrollments', existing.id));
          recordId = Number(existing.id);
        } else {
          const created = await db.run(
            'INSERT INTO enrollments (student_id, course_id, academic_year, status) VALUES (?, ?, ?, ?)',
            [studentId, courseId, academicYear, status]
          );
          recordId = Number(created.id);
        }
      }
    } else {
      requireRole(user, ['admin', 'profesor']);
      const studentId = parseId(payload.student_id, 'estudiante');
      const courseId = parseId(payload.course_id, 'curso');
      const attendanceDate = requiredText(payload.attendance_date, 'fecha', 10);
      const status = String(payload.status || '');
      validateAttendanceStatus(status);
      if (!validIsoDate(attendanceDate)) {
        throw new SyncError(400, 'invalid_date', 'La fecha de asistencia no es válida.');
      }
      const course = await db.get('SELECT * FROM courses WHERE id = ?', [courseId]);
      if (!course) throw new SyncError(404, 'not_found', 'No se encontró el curso.');
      if (user.role === 'profesor' && Number(course.teacher_id) !== actorId) {
        throw new SyncError(403, 'course_forbidden', 'No tienes permisos para registrar asistencia en ese curso.');
      }
      const enrollment = await db.get(`
        SELECT e.id FROM enrollments e
        JOIN students s ON s.id = e.student_id
        WHERE e.student_id = ? AND e.course_id = ? AND e.status = 'activo' AND s.status = 'activo'
      `, [studentId, courseId]);
      if (!enrollment) throw new SyncError(400, 'invalid_enrollment', 'El estudiante no está activo en ese curso.');
      const observation = String(payload.observation || '').slice(0, 1000);
      if (remoteId) {
        const current = await db.get('SELECT * FROM attendance WHERE id = ?', [remoteId]);
        if (!current) throw new SyncError(404, 'not_found', 'No se encontró el registro de asistencia.');
        await verifyBaseVersion(db, operation, 'attendance', remoteId);
        if (Number(current.student_id) !== studentId || Number(current.course_id) !== courseId || current.attendance_date !== attendanceDate) {
          throw new SyncError(400, 'immutable_key', 'No se puede cambiar el estudiante, curso o fecha de un registro existente.');
        }
        await db.run(
          'UPDATE attendance SET status = ?, observation = ?, recorded_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
          [status, observation, actorId, remoteId]
        );
        recordId = remoteId;
      } else {
        const existing = await db.get(
          'SELECT * FROM attendance WHERE student_id = ? AND course_id = ? AND attendance_date = ?',
          [studentId, courseId, attendanceDate]
        );
        if (existing) {
          if (existing.status !== status || (existing.observation || '') !== observation) {
            conflict('Ya existe una asistencia distinta para esa fecha.', existing, await currentVersion(db, 'attendance', existing.id));
          }
          recordId = Number(existing.id);
        } else {
          const created = await db.run(`
            INSERT INTO attendance
              (student_id, course_id, attendance_date, status, observation, recorded_by, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
          `, [studentId, courseId, attendanceDate, status, observation, actorId]);
          recordId = Number(created.id);
        }
      }
      await reconcileAttendanceAlerts({
        studentId,
        courseId,
        academicYear: course.academic_year,
        db
      });
    }

    const version = await currentVersion(db, canonicalType, recordId);
    const saved = { status: 'accepted', entity: canonicalType, remote_id: recordId, version };
    await logAudit(actorId, `sync_${entityType}`, recordId, 'upsert', { operationId });
    await db.run(
      'INSERT INTO sync_operations (operation_id, user_id, entity_type, record_id, result_json) VALUES (?, ?, ?, ?, ?)',
      [operationId, actorId, entityType, recordId, JSON.stringify(saved)]
    );
    return saved;
  });
  return result;
}

module.exports = {
  SyncError,
  applyOperation,
  buildSnapshot,
  createToken,
  hashToken,
  isUuid,
  parseId,
  pullChanges
};
