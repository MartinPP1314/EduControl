CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  rut TEXT UNIQUE NOT NULL,
  full_name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'profesor', 'estudiante', 'apoderado')),
  active SMALLINT NOT NULL DEFAULT 1,
  created_at TIMESTAMP WITHOUT TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS students (
  id SERIAL PRIMARY KEY,
  rut TEXT UNIQUE NOT NULL,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  email TEXT,
  status TEXT NOT NULL DEFAULT 'activo' CHECK (status IN ('activo', 'inactivo')),
  inscription_date TEXT NOT NULL,
  created_at TIMESTAMP WITHOUT TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS guardian_students (
  id SERIAL PRIMARY KEY,
  guardian_user_id INTEGER NOT NULL REFERENCES users(id),
  student_id INTEGER NOT NULL REFERENCES students(id),
  relationship TEXT,
  active SMALLINT NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  linked_by INTEGER REFERENCES users(id),
  linked_at TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  unlinked_by INTEGER REFERENCES users(id),
  unlinked_at TIMESTAMP WITHOUT TIME ZONE,
  UNIQUE (guardian_user_id, student_id)
);

CREATE TABLE IF NOT EXISTS courses (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  level TEXT NOT NULL,
  academic_year TEXT NOT NULL,
  teacher_id INTEGER REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'activo' CHECK (status IN ('activo', 'inactivo')),
  created_at TIMESTAMP WITHOUT TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS enrollments (
  id SERIAL PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id),
  course_id INTEGER NOT NULL REFERENCES courses(id),
  academic_year TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'activo' CHECK (status IN ('activo', 'inactivo')),
  enrolled_at TIMESTAMP WITHOUT TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (student_id, course_id, academic_year)
);

CREATE TABLE IF NOT EXISTS student_qr_credentials (
  id SERIAL PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id),
  token_hash TEXT NOT NULL UNIQUE,
  issued_by INTEGER NOT NULL REFERENCES users(id),
  issued_at TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_by INTEGER REFERENCES users(id),
  revoked_at TIMESTAMP WITHOUT TIME ZONE
);

CREATE TABLE IF NOT EXISTS attendance (
  id SERIAL PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id),
  course_id INTEGER NOT NULL REFERENCES courses(id),
  attendance_date TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('Presente', 'Ausente', 'Atrasado', 'Justificado')),
  observation TEXT,
  recorded_by INTEGER NOT NULL REFERENCES users(id),
  created_at TIMESTAMP WITHOUT TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITHOUT TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (student_id, course_id, attendance_date)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  entity_type TEXT NOT NULL,
  entity_id INTEGER,
  action TEXT NOT NULL,
  details TEXT,
  created_at TIMESTAMP WITHOUT TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS attendance_alerts (
  id SERIAL PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id),
  course_id INTEGER NOT NULL REFERENCES courses(id),
  academic_year TEXT NOT NULL,
  alert_type TEXT NOT NULL CHECK (alert_type IN ('asistencia_bajo_85', 'tres_ausencias_consecutivas')),
  status TEXT NOT NULL DEFAULT 'pendiente' CHECK (status IN ('pendiente', 'revisada', 'resuelta')),
  attendance_percentage REAL,
  consecutive_absences INTEGER,
  streak_start_date TEXT,
  trigger_date TEXT NOT NULL,
  condition_cleared_at TIMESTAMP WITHOUT TIME ZONE,
  generated_at TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved_at TIMESTAMP WITHOUT TIME ZONE,
  resolved_by INTEGER REFERENCES users(id),
  resolution_note TEXT
);

CREATE TABLE IF NOT EXISTS api_sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  access_token_hash TEXT UNIQUE NOT NULL,
  refresh_token_hash TEXT UNIQUE NOT NULL,
  access_expires_at BIGINT NOT NULL,
  refresh_expires_at BIGINT NOT NULL,
  revoked_at BIGINT,
  created_at TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sync_operations (
  operation_id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  entity_type TEXT NOT NULL,
  record_id INTEGER NOT NULL,
  result_json TEXT NOT NULL,
  created_at TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sync_change_log (
  id BIGSERIAL PRIMARY KEY,
  entity_type TEXT NOT NULL,
  record_id INTEGER NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('upsert', 'delete')),
  changed_at TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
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

CREATE OR REPLACE FUNCTION educontrol_record_sync_change() RETURNS TRIGGER AS $$
DECLARE
  target_id INTEGER;
BEGIN
  IF TG_OP = 'DELETE' THEN
    target_id := OLD.id;
  ELSE
    target_id := NEW.id;
  END IF;

  INSERT INTO sync_change_log (entity_type, record_id, operation)
  VALUES (TG_TABLE_NAME, target_id, CASE WHEN TG_OP = 'DELETE' THEN 'delete' ELSE 'upsert' END);

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DO $sync_triggers$
DECLARE
  table_name TEXT;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['users', 'students', 'courses', 'enrollments', 'attendance', 'guardian_students']
  LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_trigger
      WHERE tgname = 'educontrol_sync_change'
        AND tgrelid = table_name::regclass
        AND NOT tgisinternal
    ) THEN
      EXECUTE format(
        'CREATE TRIGGER educontrol_sync_change AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION educontrol_record_sync_change()',
        table_name
      );
    END IF;
  END LOOP;
END
$sync_triggers$;
