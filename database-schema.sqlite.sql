PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rut TEXT UNIQUE NOT NULL,
  full_name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'profesor', 'estudiante', 'apoderado')),
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS students (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rut TEXT UNIQUE NOT NULL,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  email TEXT,
  status TEXT NOT NULL DEFAULT 'activo' CHECK (status IN ('activo', 'inactivo')),
  inscription_date TEXT NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS guardian_students (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guardian_user_id INTEGER NOT NULL REFERENCES users(id),
  student_id INTEGER NOT NULL REFERENCES students(id),
  relationship TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  linked_by INTEGER REFERENCES users(id),
  linked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  unlinked_by INTEGER REFERENCES users(id),
  unlinked_at TEXT,
  UNIQUE (guardian_user_id, student_id)
);

CREATE TABLE IF NOT EXISTS courses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  level TEXT NOT NULL,
  academic_year TEXT NOT NULL,
  teacher_id INTEGER REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'activo' CHECK (status IN ('activo', 'inactivo')),
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS enrollments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER NOT NULL REFERENCES students(id),
  course_id INTEGER NOT NULL REFERENCES courses(id),
  academic_year TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'activo' CHECK (status IN ('activo', 'inactivo')),
  enrolled_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (student_id, course_id, academic_year)
);

CREATE TABLE IF NOT EXISTS student_qr_credentials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER NOT NULL REFERENCES students(id),
  token_hash TEXT NOT NULL UNIQUE,
  issued_by INTEGER NOT NULL REFERENCES users(id),
  issued_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_by INTEGER REFERENCES users(id),
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS attendance (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER NOT NULL REFERENCES students(id),
  course_id INTEGER NOT NULL REFERENCES courses(id),
  attendance_date TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('Presente', 'Ausente', 'Atrasado', 'Justificado')),
  observation TEXT,
  recorded_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (student_id, course_id, attendance_date)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id),
  entity_type TEXT NOT NULL,
  entity_id INTEGER,
  action TEXT NOT NULL,
  details TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS attendance_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER NOT NULL REFERENCES students(id),
  course_id INTEGER NOT NULL REFERENCES courses(id),
  academic_year TEXT NOT NULL,
  alert_type TEXT NOT NULL CHECK (alert_type IN ('asistencia_bajo_85', 'tres_ausencias_consecutivas')),
  status TEXT NOT NULL DEFAULT 'pendiente' CHECK (status IN ('pendiente', 'revisada', 'resuelta')),
  attendance_percentage REAL,
  consecutive_absences INTEGER,
  streak_start_date TEXT,
  trigger_date TEXT NOT NULL,
  condition_cleared_at TEXT,
  generated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved_at TEXT,
  resolved_by INTEGER REFERENCES users(id),
  resolution_note TEXT
);

CREATE TABLE IF NOT EXISTS api_sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  access_token_hash TEXT UNIQUE NOT NULL,
  refresh_token_hash TEXT UNIQUE NOT NULL,
  access_expires_at INTEGER NOT NULL,
  refresh_expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sync_operations (
  operation_id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  entity_type TEXT NOT NULL,
  record_id INTEGER NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sync_change_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type TEXT NOT NULL,
  record_id INTEGER NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('upsert', 'delete')),
  changed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_students_rut ON students(rut);
CREATE INDEX IF NOT EXISTS idx_courses_teacher_id ON courses(teacher_id);
CREATE INDEX IF NOT EXISTS idx_enrollments_course ON enrollments(course_id);
CREATE INDEX IF NOT EXISTS idx_student_qr_student ON student_qr_credentials(student_id, revoked_at);
CREATE INDEX IF NOT EXISTS idx_attendance_date ON attendance(attendance_date);
CREATE INDEX IF NOT EXISTS idx_guardian_students_guardian_active ON guardian_students(guardian_user_id, active);
CREATE INDEX IF NOT EXISTS idx_guardian_students_student_active ON guardian_students(student_id, active);
CREATE INDEX IF NOT EXISTS idx_audit_log_created ON audit_log(created_at);
CREATE INDEX IF NOT EXISTS idx_attendance_alerts_status_generated ON attendance_alerts(status, generated_at);
CREATE INDEX IF NOT EXISTS idx_attendance_alerts_course ON attendance_alerts(course_id, generated_at);
CREATE INDEX IF NOT EXISTS idx_sync_changes_entity_record ON sync_change_log(entity_type, record_id, id);
CREATE INDEX IF NOT EXISTS idx_api_sessions_user ON api_sessions(user_id, revoked_at, refresh_expires_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_attendance_alerts_streak_event
  ON attendance_alerts(student_id, course_id, academic_year, alert_type, trigger_date)
  WHERE alert_type = 'tres_ausencias_consecutivas';
CREATE UNIQUE INDEX IF NOT EXISTS idx_attendance_alerts_active_low_attendance
  ON attendance_alerts(student_id, course_id, academic_year, alert_type)
  WHERE alert_type = 'asistencia_bajo_85' AND condition_cleared_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_student_qr_one_active_per_student
  ON student_qr_credentials(student_id)
  WHERE revoked_at IS NULL;

CREATE TRIGGER IF NOT EXISTS sync_users_insert AFTER INSERT ON users
BEGIN
  INSERT INTO sync_change_log (entity_type, record_id, operation) VALUES ('users', NEW.id, 'upsert');
END;
CREATE TRIGGER IF NOT EXISTS sync_users_update AFTER UPDATE ON users
BEGIN
  INSERT INTO sync_change_log (entity_type, record_id, operation) VALUES ('users', NEW.id, 'upsert');
END;
CREATE TRIGGER IF NOT EXISTS sync_users_delete AFTER DELETE ON users
BEGIN
  INSERT INTO sync_change_log (entity_type, record_id, operation) VALUES ('users', OLD.id, 'delete');
END;

CREATE TRIGGER IF NOT EXISTS sync_students_insert AFTER INSERT ON students
BEGIN
  INSERT INTO sync_change_log (entity_type, record_id, operation) VALUES ('students', NEW.id, 'upsert');
END;
CREATE TRIGGER IF NOT EXISTS sync_students_update AFTER UPDATE ON students
BEGIN
  INSERT INTO sync_change_log (entity_type, record_id, operation) VALUES ('students', NEW.id, 'upsert');
END;
CREATE TRIGGER IF NOT EXISTS sync_students_delete AFTER DELETE ON students
BEGIN
  INSERT INTO sync_change_log (entity_type, record_id, operation) VALUES ('students', OLD.id, 'delete');
END;

CREATE TRIGGER IF NOT EXISTS sync_courses_insert AFTER INSERT ON courses
BEGIN
  INSERT INTO sync_change_log (entity_type, record_id, operation) VALUES ('courses', NEW.id, 'upsert');
END;
CREATE TRIGGER IF NOT EXISTS sync_courses_update AFTER UPDATE ON courses
BEGIN
  INSERT INTO sync_change_log (entity_type, record_id, operation) VALUES ('courses', NEW.id, 'upsert');
END;
CREATE TRIGGER IF NOT EXISTS sync_courses_delete AFTER DELETE ON courses
BEGIN
  INSERT INTO sync_change_log (entity_type, record_id, operation) VALUES ('courses', OLD.id, 'delete');
END;

CREATE TRIGGER IF NOT EXISTS sync_enrollments_insert AFTER INSERT ON enrollments
BEGIN
  INSERT INTO sync_change_log (entity_type, record_id, operation) VALUES ('enrollments', NEW.id, 'upsert');
END;
CREATE TRIGGER IF NOT EXISTS sync_enrollments_update AFTER UPDATE ON enrollments
BEGIN
  INSERT INTO sync_change_log (entity_type, record_id, operation) VALUES ('enrollments', NEW.id, 'upsert');
END;
CREATE TRIGGER IF NOT EXISTS sync_enrollments_delete AFTER DELETE ON enrollments
BEGIN
  INSERT INTO sync_change_log (entity_type, record_id, operation) VALUES ('enrollments', OLD.id, 'delete');
END;

CREATE TRIGGER IF NOT EXISTS sync_attendance_insert AFTER INSERT ON attendance
BEGIN
  INSERT INTO sync_change_log (entity_type, record_id, operation) VALUES ('attendance', NEW.id, 'upsert');
END;
CREATE TRIGGER IF NOT EXISTS sync_attendance_update AFTER UPDATE ON attendance
BEGIN
  INSERT INTO sync_change_log (entity_type, record_id, operation) VALUES ('attendance', NEW.id, 'upsert');
END;
CREATE TRIGGER IF NOT EXISTS sync_attendance_delete AFTER DELETE ON attendance
BEGIN
  INSERT INTO sync_change_log (entity_type, record_id, operation) VALUES ('attendance', OLD.id, 'delete');
END;

CREATE TRIGGER IF NOT EXISTS sync_guardian_students_insert AFTER INSERT ON guardian_students
BEGIN
  INSERT INTO sync_change_log (entity_type, record_id, operation) VALUES ('guardian_students', NEW.id, 'upsert');
END;
CREATE TRIGGER IF NOT EXISTS sync_guardian_students_update AFTER UPDATE ON guardian_students
BEGIN
  INSERT INTO sync_change_log (entity_type, record_id, operation) VALUES ('guardian_students', NEW.id, 'upsert');
END;
CREATE TRIGGER IF NOT EXISTS sync_guardian_students_delete AFTER DELETE ON guardian_students
BEGIN
  INSERT INTO sync_change_log (entity_type, record_id, operation) VALUES ('guardian_students', OLD.id, 'delete');
END;
