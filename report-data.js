const REPORT_TYPES = Object.freeze({
  student: 'Informe individual de asistencia',
  course: 'Informe general por curso',
  period: 'Informe de asistencia por período',
  enrollments: 'Informe de matrículas',
  incidents: 'Informe de atrasos e inasistencias'
});

function createReportError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function ensureReportRole(user) {
  if (!user || !['admin', 'profesor'].includes(user.role)) {
    throw createReportError(403, 'No tienes permiso para consultar estos informes.');
  }
}

function periodLabel(filters) {
  if (filters.dateFrom && filters.dateTo) return `${filters.dateFrom} al ${filters.dateTo}`;
  if (filters.dateFrom) return `Desde ${filters.dateFrom}`;
  if (filters.dateTo) return `Hasta ${filters.dateTo}`;
  return 'Todo el período disponible';
}

function summarizeAttendance(rows) {
  const counts = { Presente: 0, Atrasado: 0, Ausente: 0, Justificado: 0 };
  for (const row of rows) {
    if (Object.prototype.hasOwnProperty.call(counts, row.status)) counts[row.status] += 1;
  }
  const evaluableSessions = counts.Presente + counts.Atrasado + counts.Ausente;
  const attendancePercentage = evaluableSessions
    ? ((counts.Presente + counts.Atrasado) / evaluableSessions) * 100
    : null;
  return { ...counts, evaluableSessions, attendancePercentage };
}

function percentageLabel(value) {
  return value === null ? 'Sin sesiones evaluables' : `${value.toFixed(1)}%`;
}

function attendanceSummary(rows, studentCount) {
  const metrics = summarizeAttendance(rows);
  const totals = studentCount === null
    ? [
        { label: 'Clases registradas', value: rows.length },
        { label: 'Clases asistidas', value: metrics.Presente + metrics.Atrasado }
      ]
    : [{ label: 'Estudiantes', value: studentCount }];
  return [
    ...totals,
    { label: 'Presentes', value: metrics.Presente },
    { label: 'Atrasados', value: metrics.Atrasado },
    { label: 'Inasistencias', value: metrics.Ausente },
    { label: 'Justificados', value: metrics.Justificado },
    { label: 'Asistencia', value: percentageLabel(metrics.attendancePercentage) }
  ];
}

function courseScope(user, alias = 'c') {
  return user.role === 'profesor' ? `${alias}.teacher_id = ?` : '1 = 1';
}

function addAttendanceFilters(where, params, filters) {
  if (filters.courseId) {
    where.push('a.course_id = ?');
    params.push(filters.courseId);
  }
  if (filters.studentId) {
    where.push('a.student_id = ?');
    params.push(filters.studentId);
  }
  if (filters.dateFrom) {
    where.push('a.attendance_date >= ?');
    params.push(filters.dateFrom);
  }
  if (filters.dateTo) {
    where.push('a.attendance_date <= ?');
    params.push(filters.dateTo);
  }
}

async function getAttendanceRows(all, user, filters = {}) {
  const where = [courseScope(user)];
  const params = [];
  if (user.role === 'profesor') params.push(user.id);
  addAttendanceFilters(where, params, filters);

  if (filters.activeEnrollmentsOnly) {
    where.push(`EXISTS (
      SELECT 1 FROM enrollments e
      WHERE e.student_id = a.student_id AND e.course_id = a.course_id AND e.status = 'activo'
    )`);
  }

  return all(`
    SELECT a.id, a.student_id, a.course_id, a.attendance_date, a.status, a.observation,
      s.first_name, s.last_name, s.rut, c.name AS course_name, c.level AS course_level,
      c.academic_year, u.full_name AS teacher_name
    FROM attendance a
    JOIN students s ON s.id = a.student_id
    JOIN courses c ON c.id = a.course_id
    LEFT JOIN users u ON u.id = c.teacher_id
    WHERE ${where.join(' AND ')}
    ORDER BY a.attendance_date, c.name, s.last_name, s.first_name
  `, params);
}

function groupBy(rows, keyOf) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}

function metricRow(records, fields) {
  const metrics = summarizeAttendance(records);
  return {
    ...fields,
    present: metrics.Presente,
    late: metrics.Atrasado,
    absent: metrics.Ausente,
    justified: metrics.Justificado,
    attendancePercentage: percentageLabel(metrics.attendancePercentage)
  };
}

function attendanceDetailRows(records) {
  return records.map((row) => ({
    date: row.attendance_date,
    student: `${row.first_name} ${row.last_name}`,
    rut: row.rut,
    course: `${row.course_name} (${row.academic_year})`,
    status: row.status,
    observation: row.observation || ''
  }));
}

function makeReport(type, subject, filters, establishmentName, sections, records, studentCount) {
  return {
    type,
    title: REPORT_TYPES[type],
    subject,
    establishmentName: establishmentName || '',
    generatedAt: new Date().toLocaleString('es-CL', { timeZone: 'America/Santiago' }),
    period: periodLabel(filters),
    summary: attendanceSummary(records, studentCount),
    sections
  };
}

async function buildStudentReport({ all, get, user, filters, establishmentName }) {
  const studentParams = [filters.studentId];
  let visibility = '';
  if (user.role === 'profesor') {
    visibility = `AND EXISTS (
      SELECT 1 FROM enrollments allowed_e
      JOIN courses allowed_c ON allowed_c.id = allowed_e.course_id
      WHERE allowed_e.student_id = s.id AND allowed_c.teacher_id = ?
    )`;
    studentParams.push(user.id);
  }
  const student = await get(`SELECT s.* FROM students s WHERE s.id = ? ${visibility}`, studentParams);
  if (!student) throw createReportError(404, 'No se encontró el estudiante en tus cursos autorizados.');

  const courseParams = [student.id];
  let courseVisibility = '';
  if (user.role === 'profesor') {
    courseVisibility = 'AND c.teacher_id = ?';
    courseParams.push(user.id);
  }
  const studentCourses = await all(`
    SELECT DISTINCT c.id, c.name, c.academic_year
    FROM enrollments e
    JOIN courses c ON c.id = e.course_id
    WHERE e.student_id = ? ${courseVisibility}
    ORDER BY c.name
  `, courseParams);
  const records = await getAttendanceRows(all, user, { ...filters, studentId: student.id });
  const recordsByCourse = groupBy(records, (row) => row.course_id);
  const coursesById = new Map(studentCourses.map((course) => [course.id, course]));
  for (const [courseId, [record]] of recordsByCourse) {
    if (!coursesById.has(courseId)) {
      coursesById.set(courseId, { id: courseId, name: record.course_name, academic_year: record.academic_year });
    }
  }
  const courseRows = [...coursesById.values()].map((course) => metricRow(
    recordsByCourse.get(course.id) || [],
    { course: course.name, academicYear: course.academic_year }
  ));

  return makeReport(
    'student',
    `${student.first_name} ${student.last_name}`,
    filters,
    establishmentName,
    [
      {
        title: 'Ficha del estudiante',
        columns: [
          { key: 'name', label: 'Nombre completo' },
          { key: 'rut', label: 'RUT' },
          { key: 'email', label: 'Correo' },
          { key: 'status', label: 'Estado' },
          { key: 'inscriptionDate', label: 'Fecha de inscripción' }
        ],
        rows: [{
          name: `${student.first_name} ${student.last_name}`,
          rut: student.rut,
          email: student.email,
          status: student.status,
          inscriptionDate: student.inscription_date
        }]
      },
      {
        title: 'Asistencia por curso',
        columns: [
          { key: 'course', label: 'Curso' },
          { key: 'academicYear', label: 'Año' },
          { key: 'present', label: 'Presentes' },
          { key: 'late', label: 'Atrasos' },
          { key: 'absent', label: 'Inasistencias' },
          { key: 'justified', label: 'Justificados' },
          { key: 'attendancePercentage', label: '% Asistencia' }
        ],
        rows: courseRows
      },
      {
        title: 'Detalle de asistencia',
        columns: [
          { key: 'date', label: 'Fecha' },
          { key: 'course', label: 'Curso' },
          { key: 'status', label: 'Estado' },
          { key: 'observation', label: 'Observación' }
        ],
        rows: attendanceDetailRows(records)
      }
    ],
    records,
    null
  );
}

async function buildCourseReport({ all, get, user, filters, establishmentName }) {
  const params = [filters.courseId];
  let visibility = '';
  if (user.role === 'profesor') {
    visibility = 'AND c.teacher_id = ?';
    params.push(user.id);
  }
  const course = await get(`
    SELECT c.*, u.full_name AS teacher_name
    FROM courses c
    LEFT JOIN users u ON u.id = c.teacher_id
    WHERE c.id = ? ${visibility}
  `, params);
  if (!course) throw createReportError(404, 'No se encontró el curso en tus cursos autorizados.');

  const enrollments = await all(`
    SELECT s.id AS student_id, s.first_name, s.last_name, s.rut
    FROM enrollments e
    JOIN students s ON s.id = e.student_id
    WHERE e.course_id = ? AND e.status = 'activo'
    ORDER BY s.last_name, s.first_name
  `, [course.id]);
  const records = await getAttendanceRows(all, user, {
    ...filters,
    activeEnrollmentsOnly: true
  });
  const recordsByStudent = groupBy(records, (row) => row.student_id);
  const students = enrollments.map((student) => metricRow(
    recordsByStudent.get(student.student_id) || [],
    {
      student: `${student.first_name} ${student.last_name}`,
      rut: student.rut
    }
  ));

  return makeReport(
    'course',
    course.teacher_name
      ? `${course.name} - ${course.level} (${course.academic_year}) · Profesor: ${course.teacher_name}`
      : `${course.name} - ${course.level} (${course.academic_year})`,
    filters,
    establishmentName,
    [
      {
        title: 'Estadísticas por estudiante',
        columns: [
          { key: 'student', label: 'Estudiante' },
          { key: 'rut', label: 'RUT' },
          { key: 'present', label: 'Presentes' },
          { key: 'late', label: 'Atrasos' },
          { key: 'absent', label: 'Inasistencias' },
          { key: 'justified', label: 'Justificados' },
          { key: 'attendancePercentage', label: '% Asistencia' }
        ],
        rows: students
      },
      {
        title: 'Detalle de asistencia',
        columns: [
          { key: 'date', label: 'Fecha' },
          { key: 'student', label: 'Estudiante' },
          { key: 'rut', label: 'RUT' },
          { key: 'status', label: 'Estado' },
          { key: 'observation', label: 'Observación' }
        ],
        rows: attendanceDetailRows(records)
      }
    ],
    records,
    enrollments.length
  );
}

async function buildPeriodReport({ all, user, filters, establishmentName }) {
  const records = await getAttendanceRows(all, user, filters);
  const byCourse = groupBy(records, (row) => row.course_id);
  const courseRows = Array.from(byCourse.values()).map((courseRecords) => {
    const course = courseRecords[0];
    return metricRow(courseRecords, {
      course: course.course_name,
      academicYear: course.academic_year
    });
  });
  const studentCount = new Set(records.map((row) => row.student_id)).size;

  return makeReport(
    'period',
    filters.courseId ? (records[0] ? records[0].course_name : 'Curso seleccionado') : 'Cursos autorizados',
    filters,
    establishmentName,
    [
      {
        title: 'Resumen por curso',
        columns: [
          { key: 'course', label: 'Curso' },
          { key: 'academicYear', label: 'Año' },
          { key: 'present', label: 'Presentes' },
          { key: 'late', label: 'Atrasos' },
          { key: 'absent', label: 'Inasistencias' },
          { key: 'justified', label: 'Justificados' },
          { key: 'attendancePercentage', label: '% Asistencia' }
        ],
        rows: courseRows
      },
      {
        title: 'Detalle del período',
        columns: [
          { key: 'date', label: 'Fecha' },
          { key: 'student', label: 'Estudiante' },
          { key: 'rut', label: 'RUT' },
          { key: 'course', label: 'Curso' },
          { key: 'status', label: 'Estado' },
          { key: 'observation', label: 'Observación' }
        ],
        rows: attendanceDetailRows(records)
      }
    ],
    records,
    studentCount
  );
}

async function buildEnrollmentReport({ all, user, filters, establishmentName }) {
  const where = [courseScope(user)];
  const params = [];
  if (user.role === 'profesor') params.push(user.id);
  if (filters.courseId) {
    where.push('c.id = ?');
    params.push(filters.courseId);
  }
  if (filters.dateFrom) {
    where.push('DATE(e.enrolled_at) >= ?');
    params.push(filters.dateFrom);
  }
  if (filters.dateTo) {
    where.push('DATE(e.enrolled_at) <= ?');
    params.push(filters.dateTo);
  }
  const enrollments = await all(`
    SELECT e.id, e.student_id, e.course_id, e.academic_year, e.status, e.enrolled_at,
      s.first_name, s.last_name, s.rut, c.name AS course_name, c.academic_year AS course_year,
      u.full_name AS teacher_name
    FROM enrollments e
    JOIN students s ON s.id = e.student_id
    JOIN courses c ON c.id = e.course_id
    LEFT JOIN users u ON u.id = c.teacher_id
    WHERE ${where.join(' AND ')}
    ORDER BY e.academic_year DESC, c.name, s.last_name, s.first_name
  `, params);
  const courseIds = Array.from(new Set(enrollments.map((item) => item.course_id)));
  let records = [];
  if (courseIds.length) {
    const attendanceByCourse = await getAttendanceRows(all, user, filters);
    const enrollmentKeys = new Set(enrollments.map((item) => `${item.student_id}:${item.course_id}`));
    records = attendanceByCourse.filter((row) => enrollmentKeys.has(`${row.student_id}:${row.course_id}`));
  }
  const recordsByEnrollment = groupBy(records, (row) => `${row.student_id}:${row.course_id}`);
  const enrollmentRows = enrollments.map((enrollment) => {
    const metrics = metricRow(recordsByEnrollment.get(`${enrollment.student_id}:${enrollment.course_id}`) || [], {
      student: `${enrollment.first_name} ${enrollment.last_name}`,
      rut: enrollment.rut,
      course: enrollment.course_name,
      academicYear: enrollment.academic_year,
      teacher: enrollment.teacher_name || 'Sin asignar',
      enrollmentStatus: enrollment.status,
      enrolledAt: String(enrollment.enrolled_at || '').slice(0, 10)
    });
    return metrics;
  });

  return makeReport(
    'enrollments',
    filters.courseId && enrollments[0] ? enrollments[0].course_name : 'Cursos autorizados',
    filters,
    establishmentName,
    [{
      title: 'Matrículas y asistencia',
      columns: [
        { key: 'student', label: 'Estudiante' },
        { key: 'rut', label: 'RUT' },
        { key: 'course', label: 'Curso' },
        { key: 'academicYear', label: 'Año académico' },
        { key: 'teacher', label: 'Profesor' },
        { key: 'enrollmentStatus', label: 'Estado matrícula' },
        { key: 'enrolledAt', label: 'Fecha matrícula' },
        { key: 'present', label: 'Presentes' },
        { key: 'late', label: 'Atrasos' },
        { key: 'absent', label: 'Inasistencias' },
        { key: 'justified', label: 'Justificados' },
        { key: 'attendancePercentage', label: '% Asistencia' }
      ],
      rows: enrollmentRows
    }],
    records,
    new Set(enrollments.map((item) => item.student_id)).size
  );
}

async function buildIncidentReport({ all, user, filters, establishmentName }) {
  const records = await getAttendanceRows(all, user, filters);
  const incidents = records.filter((row) => row.status === 'Ausente' || row.status === 'Atrasado');
  const studentCount = new Set(incidents.map((row) => row.student_id)).size;

  return makeReport(
    'incidents',
    filters.courseId ? (records[0] ? records[0].course_name : 'Curso seleccionado') : 'Cursos autorizados',
    filters,
    establishmentName,
    [{
      title: 'Detalle de atrasos e inasistencias',
      columns: [
        { key: 'date', label: 'Fecha' },
        { key: 'student', label: 'Estudiante' },
        { key: 'rut', label: 'RUT' },
        { key: 'course', label: 'Curso' },
        { key: 'status', label: 'Estado' },
        { key: 'observation', label: 'Observación' }
      ],
      rows: attendanceDetailRows(incidents)
    }],
    records,
    studentCount
  );
}

async function buildReport({ all, get, user, type, filters, establishmentName }) {
  ensureReportRole(user);
  if (!Object.prototype.hasOwnProperty.call(REPORT_TYPES, type)) {
    throw createReportError(400, 'Tipo de informe no válido.');
  }
  if (filters.courseId) {
    const params = [filters.courseId];
    let teacherScope = '';
    if (user.role === 'profesor') {
      teacherScope = 'AND teacher_id = ?';
      params.push(user.id);
    }
    const authorizedCourse = await get(
      `SELECT id FROM courses WHERE id = ? ${teacherScope}`,
      params
    );
    if (!authorizedCourse) {
      throw createReportError(404, 'No se encontró el curso en tus cursos autorizados.');
    }
  }
  if (type === 'student') {
    if (!filters.studentId) throw createReportError(400, 'Selecciona un estudiante.');
    return buildStudentReport({ all, get, user, filters, establishmentName });
  }
  if (type === 'course') {
    if (!filters.courseId) throw createReportError(400, 'Selecciona un curso.');
    return buildCourseReport({ all, get, user, filters, establishmentName });
  }
  if (type === 'period') return buildPeriodReport({ all, user, filters, establishmentName });
  if (type === 'enrollments') return buildEnrollmentReport({ all, user, filters, establishmentName });
  return buildIncidentReport({ all, user, filters, establishmentName });
}

module.exports = {
  REPORT_TYPES,
  buildReport,
  createReportError,
  percentageLabel,
  summarizeAttendance
};
