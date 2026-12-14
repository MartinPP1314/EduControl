const crypto = require('crypto');

const QR_PREFIX = 'EDUCONTROL:1:';

class StudentQrError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function createStudentQrToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function createStudentQrCode(token) {
  return `${QR_PREFIX}${token}`;
}

function hashStudentQrToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function parseStudentQrCode(value) {
  const code = String(value || '');
  if (!code.startsWith(QR_PREFIX)) return null;
  const token = code.slice(QR_PREFIX.length);
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  return token;
}

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

async function resolveStudentQr({ db, user, code, courseId, attendanceDate }) {
  if (!user || user.role !== 'profesor') {
    throw new StudentQrError(403, 'forbidden', 'Solo un profesor puede registrar asistencia mediante QR.');
  }

  const token = parseStudentQrCode(code);
  if (!token) {
    throw new StudentQrError(400, 'invalid_qr', 'El código QR no es válido.');
  }
  if (!Number.isSafeInteger(courseId) || courseId <= 0 || !isValidDate(attendanceDate)) {
    throw new StudentQrError(400, 'invalid_session', 'El curso o la fecha de asistencia no son válidos.');
  }

  const course = await db.get(
    "SELECT id, name, academic_year FROM courses WHERE id = ? AND teacher_id = ? AND status = 'activo'",
    [courseId, user.id]
  );
  if (!course) {
    throw new StudentQrError(403, 'course_forbidden', 'No tienes autorización para este curso.');
  }

  const student = await db.get(`
    SELECT s.id, s.first_name, s.last_name
    FROM student_qr_credentials q
    JOIN students s ON s.id = q.student_id
    WHERE q.token_hash = ? AND q.revoked_at IS NULL AND s.status = 'activo'
  `, [hashStudentQrToken(token)]);
  if (!student) {
    throw new StudentQrError(404, 'qr_not_found', 'El código no existe o fue revocado.');
  }

  const enrollment = await db.get(`
    SELECT id FROM enrollments
    WHERE student_id = ? AND course_id = ? AND academic_year = ? AND status = 'activo'
  `, [student.id, course.id, course.academic_year]);
  if (!enrollment) {
    throw new StudentQrError(403, 'student_not_enrolled', 'El estudiante no tiene matrícula activa en este curso.');
  }

  const attendance = await db.get(`
    SELECT id, status FROM attendance
    WHERE student_id = ? AND course_id = ? AND attendance_date = ?
  `, [student.id, course.id, attendanceDate]);

  return {
    student: {
      id: Number(student.id),
      full_name: `${student.first_name} ${student.last_name}`
    },
    course: { id: Number(course.id), name: course.name },
    attendance: attendance ? { status: attendance.status } : null
  };
}

module.exports = {
  StudentQrError,
  createStudentQrCode,
  createStudentQrToken,
  hashStudentQrToken,
  parseStudentQrCode,
  resolveStudentQr
};
