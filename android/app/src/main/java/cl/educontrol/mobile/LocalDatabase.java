package cl.educontrol.mobile;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.util.Base64;
import android.util.Log;

import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.text.SimpleDateFormat;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.util.Date;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.PBEKeySpec;

final class LocalDatabase extends SQLiteOpenHelper {
    private static final String DATABASE_NAME = "educontrol-mobile.db";
    private static final int DATABASE_VERSION = 4;
    private static final int PASSWORD_ITERATIONS = 120_000;
    private final Context context;

    LocalDatabase(Context context) {
        super(context, DATABASE_NAME, null, DATABASE_VERSION);
        this.context = context.getApplicationContext();
    }

    private void applyDelete(SQLiteDatabase db, String entity, long remoteId) {
        String table;
        if ("students".equals(entity)) table = "students";
        else if ("courses".equals(entity)) table = "courses";
        else if ("enrollments".equals(entity)) table = "enrollments";
        else if ("attendance".equals(entity)) table = "attendance";
        else if ("guardian_students".equals(entity)) table = "guardian_students";
        else if ("users".equals(entity)) table = "users";
        else return;
        if (remoteId <= 0) return;
        if ("students".equals(entity) || "courses".equals(entity) || "enrollments".equals(entity)) {
            ContentValues inactive = new ContentValues();
            inactive.put("status", "inactivo");
            if ("courses".equals(entity)) inactive.putNull("teacher_id");
            db.update(table, inactive, "remote_id=?", new String[]{String.valueOf(remoteId)});
        } else if ("users".equals(entity)) {
            ContentValues inactive = new ContentValues();
            inactive.put("active", 0);
            db.update(table, inactive, "remote_id=?", new String[]{String.valueOf(remoteId)});
            db.update("remote_accounts", inactive, "remote_id=?", new String[]{String.valueOf(remoteId)});
        } else {
            db.delete(table, "remote_id=?", new String[]{String.valueOf(remoteId)});
        }
    }

    private void pruneRemoteRows(SQLiteDatabase db, String table, JSONArray records) throws JSONException {
        Set<Long> allowedIds = new HashSet<>();
        if (records != null) {
            for (int i = 0; i < records.length(); i++) {
                allowedIds.add(records.getJSONObject(i).optLong("id"));
            }
        }
        List<Map<String, String>> cached = query(
                "SELECT id, remote_id FROM " + table + " WHERE remote_id IS NOT NULL");
        String entity = entityForTable(table);
        for (Map<String, String> row : cached) {
            long remoteId = longValue(value(row, "remote_id"));
            if (allowedIds.contains(remoteId)) continue;
            String localId = value(row, "id");
            ContentValues failure = new ContentValues();
            failure.put("status", "failed");
            failure.put("last_error", "El registro ya no está disponible para esta cuenta.");
            failure.put("updated_at", nowTimestamp());
            db.update("sync_outbox", failure,
                    "entity_type=? AND local_id=? AND status IN ('pending','conflict')",
                    new String[]{entity, localId});
            if ("attendance".equals(table) || "guardian_students".equals(table)) {
                db.delete(table, "id=?", new String[]{localId});
            } else {
                ContentValues inactive = new ContentValues();
                inactive.put("status", "inactivo");
                if ("courses".equals(table)) inactive.putNull("teacher_id");
                db.update(table, inactive, "id=?", new String[]{localId});
            }
        }
    }

    synchronized void saveApiSession(JSONObject response, String password) {
        SQLiteDatabase db = getWritableDatabase();
        JSONObject remoteUser = response.optJSONObject("user");
        if (remoteUser == null) throw new IllegalArgumentException("La respuesta de autenticación no contiene usuario.");
        long remoteId = remoteUser.optLong("id", 0);
        String role = remoteUser.optString("role", "");
        String email = remoteUser.optString("email", "");
        String rut = remoteUser.optString("rut", "");
        String fullName = remoteUser.optString("full_name", "");
        if (remoteId <= 0 || email.isEmpty() || fullName.isEmpty() ||
                !java.util.Arrays.asList("admin", "profesor", "estudiante", "apoderado").contains(role)) {
            throw new IllegalArgumentException("El perfil recibido del servidor no es válido.");
        }

        ContentValues remoteValues = new ContentValues();
        remoteValues.put("rut", rut);
        remoteValues.put("full_name", fullName);
        remoteValues.put("email", email);
        remoteValues.put("role", role);
        remoteValues.put("active", remoteUser.optInt("active", 1));
        remoteValues.put("password_hash", hashPassword(password));
        db.insertWithOnConflict("remote_accounts", null, withRemoteId(remoteValues, remoteId),
                SQLiteDatabase.CONFLICT_REPLACE);

        if (!"apoderado".equals(role)) {
            List<Map<String, String>> matches = query(
                    "SELECT id FROM users WHERE remote_id=? OR lower(email)=lower(?) OR rut=? LIMIT 1",
                    String.valueOf(remoteId), email, rut);
            ContentValues localValues = new ContentValues();
            localValues.put("rut", rut);
            localValues.put("full_name", fullName);
            localValues.put("email", email);
            localValues.put("password_hash", hashPassword(password));
            localValues.put("role", role);
            localValues.put("active", remoteUser.optInt("active", 1));
            localValues.put("remote_id", remoteId);
            localValues.put("auth_source", "remote");
            if (matches.isEmpty()) {
                db.insertOrThrow("users", null, localValues);
            } else {
                db.update("users", localValues, "id=?", new String[]{value(matches.get(0), "id")});
            }
        }

        db.delete("sync_state", "key='cursor'", null);
        putSyncValue("access_token", response.optString("access_token"));
        putSyncValue("refresh_token", response.optString("refresh_token"));
        putSyncValue("account_remote_id", String.valueOf(remoteId));
        putSyncValue("account_role", role);
    }

    private ContentValues withRemoteId(ContentValues values, long remoteId) {
        values.put("remote_id", remoteId);
        return values;
    }

    synchronized User authenticate(String email, String password) {
        List<Map<String, String>> remote = query(
                "SELECT remote_id, rut, full_name, email, password_hash, role FROM remote_accounts " +
                        "WHERE lower(email)=lower(?) AND active=1 LIMIT 1", email.trim());
        if (!remote.isEmpty()) {
            Map<String, String> row = remote.get(0);
            if (!verifyPassword(password, row.get("password_hash"))) return null;
            long remoteId = Long.parseLong(value(row, "remote_id"));
            List<Map<String, String>> local = query(
                    "SELECT id FROM users WHERE remote_id=? AND active=1 LIMIT 1",
                    String.valueOf(remoteId));
            long localId = local.isEmpty() ? 0 : Long.parseLong(value(local.get(0), "id"));
            return new User(localId, remoteId, row.get("rut"), row.get("full_name"),
                    row.get("email"), row.get("role"));
        }

        List<Map<String, String>> result = query(
                "SELECT id, remote_id, rut, full_name, email, password_hash, role FROM users " +
                        "WHERE lower(email) = lower(?) AND active = 1 LIMIT 1", email.trim());
        if (!result.isEmpty()) {
            Map<String, String> row = result.get(0);
            if (verifyPassword(password, row.get("password_hash"))) {
                return new User(Long.parseLong(row.get("id")), longValue(row.get("remote_id")),
                        row.get("rut"), row.get("full_name"), row.get("email"), row.get("role"));
            }
        }
        return null;
    }

    synchronized String getSyncValue(String key) {
        List<Map<String, String>> rows = query("SELECT value FROM sync_state WHERE key=?", key);
        if (rows.isEmpty()) return null;
        return SyncCrypto.decrypt(value(rows.get(0), "value"));
    }

    synchronized void putSyncValue(String key, String value) {
        if (value == null || value.isEmpty()) return;
        ContentValues values = new ContentValues();
        values.put("key", key);
        values.put("value", SyncCrypto.encrypt(value));
        getWritableDatabase().insertWithOnConflict(
                "sync_state", null, values, SQLiteDatabase.CONFLICT_REPLACE);
    }

    synchronized void clearSyncValue(String key) {
        getWritableDatabase().delete("sync_state", "key=?", new String[]{key});
    }

    synchronized void updateApiTokens(JSONObject response) {
        putSyncValue("access_token", response.optString("access_token"));
        putSyncValue("refresh_token", response.optString("refresh_token"));
    }

    synchronized void clearApiSession() {
        SQLiteDatabase db = getWritableDatabase();
        db.delete("sync_state", "key IN ('access_token','refresh_token','account_remote_id','account_role','cursor')",
                null);
    }

    synchronized void queueUpsert(String entityType, long localId, long actorRemoteId, JSONObject payload) {
        List<Map<String, String>> rows = query(
                "SELECT sync_version FROM " + tableForOperation(entityType) + " WHERE id=?",
                String.valueOf(localId));
        if (rows.isEmpty()) throw new IllegalArgumentException("No se encontró el registro local para sincronizar.");
        List<Map<String, String>> previous = query(
                "SELECT actor_remote_id FROM sync_outbox WHERE entity_type=? AND local_id=?",
                entityType, String.valueOf(localId));
        if (!previous.isEmpty() && longValue(value(previous.get(0), "actor_remote_id")) != actorRemoteId) {
            throw new IllegalStateException("El registro tiene una operación pendiente de otra cuenta.");
        }
        ContentValues values = new ContentValues();
        values.put("operation_id", UUID.randomUUID().toString());
        values.put("entity_type", entityType);
        values.put("local_id", localId);
        values.put("actor_remote_id", actorRemoteId);
        values.put("base_version", longValue(value(rows.get(0), "sync_version")));
        values.put("payload_ciphertext", SyncCrypto.encrypt(payload.toString()));
        values.put("status", "pending");
        values.put("last_error", (String) null);
        values.put("updated_at", nowTimestamp());
        getWritableDatabase().insertWithOnConflict(
                "sync_outbox", null, values, SQLiteDatabase.CONFLICT_REPLACE);
    }

    synchronized List<PendingOperation> pendingOperations(long actorRemoteId) {
        List<PendingOperation> operations = new ArrayList<>();
        try (Cursor cursor = getReadableDatabase().rawQuery(
                "SELECT operation_id, entity_type, local_id, base_version, payload_ciphertext " +
                        "FROM sync_outbox WHERE status='pending' AND actor_remote_id=? " +
                        "ORDER BY CASE entity_type WHEN 'student' THEN 0 WHEN 'professor' THEN 1 " +
                                "WHEN 'course' THEN 2 WHEN 'enrollment' THEN 3 ELSE 4 END, id",
                        new String[]{String.valueOf(actorRemoteId)})) {
            while (cursor.moveToNext()) {
                operations.add(new PendingOperation(cursor.getString(0), cursor.getString(1),
                        cursor.getLong(2), cursor.getLong(3),
                        new JSONObject(SyncCrypto.decrypt(cursor.getString(4)))));
            }
        } catch (JSONException error) {
            throw new IllegalStateException("La cola de sincronización contiene datos inválidos.", error);
        }
        return operations;
    }

    synchronized JSONObject buildApiOperation(PendingOperation pending) {
        try {
            JSONObject payload = new JSONObject(pending.payload.toString());
            if ("course".equals(pending.entityType)) {
                payload.put("teacher_id", remoteIdFor("users", payload.optLong("teacher_id", 0)));
            } else if ("enrollment".equals(pending.entityType)) {
                payload.put("student_id", remoteIdFor("students", payload.optLong("student_id", 0)));
                payload.put("course_id", remoteIdFor("courses", payload.optLong("course_id", 0)));
            } else if ("attendance".equals(pending.entityType)) {
                payload.put("student_id", remoteIdFor("students", payload.optLong("student_id", 0)));
                payload.put("course_id", remoteIdFor("courses", payload.optLong("course_id", 0)));
            }
            long remoteId = remoteIdFor(tableForOperation(pending.entityType), pending.localId);
            JSONObject operation = new JSONObject();
            operation.put("operation_id", pending.operationId);
            operation.put("entity_type", pending.entityType);
            operation.put("action", "upsert");
            operation.put("base_version", pending.baseVersion);
            operation.put("payload", payload);
            if (remoteId > 0) operation.put("remote_id", remoteId);
            return operation;
        } catch (JSONException error) {
            throw new IllegalStateException("No se pudo preparar una operación de sincronización.", error);
        }
    }

    private long remoteIdFor(String table, long localId) {
        if (localId <= 0) return 0;
        List<Map<String, String>> rows = query("SELECT remote_id FROM " + table + " WHERE id=?",
                String.valueOf(localId));
        if (rows.isEmpty()) return 0;
        long remoteId = longValue(value(rows.get(0), "remote_id"));
        if (remoteId <= 0) throw new SyncDependencyException();
        return remoteId;
    }

    synchronized void acceptOperation(String operationId, JSONObject response) {
        String entity = response.optString("entity", "");
        String table = tableForOperation(entity);
        long remoteId = response.optLong("remote_id", 0);
        long version = response.optLong("version", 0);
        List<Map<String, String>> rows = query(
                "SELECT local_id FROM sync_outbox WHERE operation_id=?", operationId);
        if (rows.isEmpty()) return;
        ContentValues values = new ContentValues();
        values.put("remote_id", remoteId);
        values.put("sync_version", version);
        update(table, values, "id=?", value(rows.get(0), "local_id"));
        getWritableDatabase().delete("sync_outbox", "operation_id=?", new String[]{operationId});
    }

    synchronized void markOperationFailed(String operationId, String status, String message,
                                          JSONObject conflict) {
        SQLiteDatabase db = getWritableDatabase();
        ContentValues values = new ContentValues();
        values.put("status", status);
        values.put("last_error", message);
        values.put("updated_at", nowTimestamp());
        db.update("sync_outbox", values, "operation_id=?", new String[]{operationId});
        if (conflict != null) {
            List<Map<String, String>> rows = query(
                    "SELECT entity_type, local_id FROM sync_outbox WHERE operation_id=?", operationId);
            if (!rows.isEmpty()) {
                ContentValues conflictValues = new ContentValues();
                conflictValues.put("operation_id", operationId);
                conflictValues.put("entity_type", value(rows.get(0), "entity_type"));
                conflictValues.put("local_id", value(rows.get(0), "local_id"));
                conflictValues.put("server_version", conflict.optLong("version", 0));
                conflictValues.put("server_data", conflict.optJSONObject("current") == null
                        ? "{}" : conflict.optJSONObject("current").toString());
                conflictValues.put("message", message);
                db.insertWithOnConflict("sync_conflicts", null, conflictValues,
                        SQLiteDatabase.CONFLICT_REPLACE);
            }
        }
    }

    synchronized void applyPull(JSONObject response) {
        long cursor = response.optLong("cursor", -1);
        if (cursor < 0) throw new IllegalArgumentException("La respuesta no contiene un cursor válido.");
        JSONObject fullRecords = null;
        JSONArray changes = null;
        if (response.optBoolean("full")) {
            fullRecords = response.optJSONObject("records");
            if (fullRecords == null) throw new IllegalArgumentException("La respuesta no contiene el snapshot.");
            for (String entity : new String[]{
                    "users", "students", "courses", "enrollments",
                    "attendance", "guardian_students"
            }) {
                if (fullRecords.optJSONArray(entity) == null) {
                    throw new IllegalArgumentException("El snapshot no contiene la lista " + entity + ".");
                }
            }
        } else {
            changes = response.optJSONArray("changes");
            if (changes == null) throw new IllegalArgumentException("La respuesta no contiene cambios válidos.");
        }

        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        try {
            if (response.optBoolean("full")) {
                applyArray(db, "users", fullRecords.optJSONArray("users"));
                applyArray(db, "students", fullRecords.optJSONArray("students"));
                applyArray(db, "courses", fullRecords.optJSONArray("courses"));
                applyArray(db, "enrollments", fullRecords.optJSONArray("enrollments"));
                applyArray(db, "attendance", fullRecords.optJSONArray("attendance"));
                applyArray(db, "guardian_students", fullRecords.optJSONArray("guardian_students"));
                pruneRemoteRows(db, "attendance", fullRecords.optJSONArray("attendance"));
                pruneRemoteRows(db, "guardian_students", fullRecords.optJSONArray("guardian_students"));
                pruneRemoteRows(db, "enrollments", fullRecords.optJSONArray("enrollments"));
                pruneRemoteRows(db, "courses", fullRecords.optJSONArray("courses"));
                pruneRemoteRows(db, "students", fullRecords.optJSONArray("students"));
            } else {
                for (int i = 0; i < changes.length(); i++) {
                    JSONObject change = changes.getJSONObject(i);
                    String entity = change.optString("entity", "");
                    if ("upsert".equals(change.optString("action")) && change.has("record")) {
                        applyRecord(db, entity, change.getJSONObject("record"));
                    } else if ("delete".equals(change.optString("action"))) {
                        long remoteId = change.optLong("remote_id", 0);
                        if (remoteId <= 0) throw new IllegalArgumentException("Un cambio no tiene un identificador válido.");
                        applyDelete(db, entity, remoteId);
                    } else {
                        throw new IllegalArgumentException("La acción de sincronización no es válida.");
                    }
                }
            }
            putSyncValue("cursor", String.valueOf(cursor));
            putSyncValue("last_sync_at", nowTimestamp());
            db.setTransactionSuccessful();
        } catch (JSONException error) {
            throw new IllegalStateException("La respuesta de sincronización contiene datos inválidos.", error);
        } finally {
            db.endTransaction();
        }
    }

    private void applyArray(SQLiteDatabase db, String entity, JSONArray records) throws JSONException {
        if (records == null) return;
        for (int i = 0; i < records.length(); i++) applyRecord(db, entity, records.getJSONObject(i));
    }

    private void applyRecord(SQLiteDatabase db, String entity, JSONObject record) throws JSONException {
        long remoteId = record.optLong("id", record.optLong("remote_id", 0));
        if (remoteId <= 0) throw new IllegalArgumentException("Un registro remoto no tiene un identificador válido.");
        String table = tableForRemoteEntity(entity);
        long version = record.optLong("sync_version", 0);
        List<Map<String, String>> localRows = query(
                "SELECT id FROM " + table + " WHERE remote_id=?", String.valueOf(remoteId));
        long localId = localRows.isEmpty() ? findLocalId(table, record) :
                Long.parseLong(value(localRows.get(0), "id"));
        if (hasPendingOperation(entityForTable(table), localId) && localId > 0) {
            ContentValues identity = new ContentValues();
            identity.put("remote_id", remoteId);
            identity.put("sync_version", version);
            db.update(table, identity, "id=?", new String[]{String.valueOf(localId)});
            return;
        }
        ContentValues values = recordValues(entity, record);
        values.put("remote_id", remoteId);
        values.put("sync_version", version);
        if ("users".equals(entity) && localId == 0) values.put("password_hash", "remote-only");
        if (localId > 0) {
            db.update(table, values, "id=?", new String[]{String.valueOf(localId)});
        } else if (!"users".equals(entity) || supportedLocalRole(record.optString("role"))) {
            db.insertWithOnConflict(table, null, values, SQLiteDatabase.CONFLICT_IGNORE);
        }
    }

    private ContentValues recordValues(String entity, JSONObject record) throws JSONException {
        ContentValues values = new ContentValues();
        if ("users".equals(entity)) {
            if (!supportedLocalRole(record.optString("role"))) {
                ContentValues remote = new ContentValues();
                remote.put("remote_id", record.getLong("id"));
                remote.put("rut", record.optString("rut"));
                remote.put("full_name", record.optString("full_name"));
                remote.put("email", record.optString("email"));
                remote.put("role", record.optString("role"));
                remote.put("active", record.optInt("active", 1));
                SQLiteDatabase db = getWritableDatabase();
                if (query("SELECT remote_id FROM remote_accounts WHERE remote_id=?",
                        String.valueOf(record.getLong("id"))).isEmpty()) {
                    remote.put("remote_id", record.getLong("id"));
                    db.insert("remote_accounts", null, remote);
                } else {
                    db.update("remote_accounts", remote, "remote_id=?",
                            new String[]{String.valueOf(record.getLong("id"))});
                }
                return new ContentValues();
            }
            values.put("rut", record.optString("rut"));
            values.put("full_name", record.optString("full_name"));
            values.put("email", record.optString("email"));
            values.put("role", record.optString("role"));
            values.put("active", record.optInt("active", 1));
            values.put("auth_source", "remote");
        } else if ("students".equals(entity)) {
            values.put("rut", record.optString("rut"));
            values.put("first_name", record.optString("first_name"));
            values.put("last_name", record.optString("last_name"));
            values.put("email", record.optString("email"));
            values.put("status", record.optString("status", "activo"));
            values.put("inscription_date", record.optString("inscription_date"));
        } else if ("courses".equals(entity)) {
            values.put("name", record.optString("name"));
            values.put("level", record.optString("level"));
            values.put("academic_year", record.optString("academic_year"));
            values.put("status", record.optString("status", "activo"));
            long teacherRemoteId = record.optLong("teacher_id", 0);
            long localTeacherId = localUserId(teacherRemoteId);
            if (localTeacherId > 0) values.put("teacher_id", localTeacherId);
            else values.putNull("teacher_id");
        } else if ("enrollments".equals(entity)) {
            values.put("student_id", localIdForRemote("students", record.optLong("student_id", 0)));
            values.put("course_id", localIdForRemote("courses", record.optLong("course_id", 0)));
            values.put("academic_year", record.optString("academic_year"));
            values.put("status", record.optString("status", "activo"));
        } else if ("attendance".equals(entity)) {
            values.put("student_id", localIdForRemote("students", record.optLong("student_id", 0)));
            values.put("course_id", localIdForRemote("courses", record.optLong("course_id", 0)));
            values.put("attendance_date", record.optString("attendance_date"));
            values.put("status", record.optString("status"));
            values.put("observation", record.optString("observation"));
            values.put("recorded_by", ensureLocalUser(record.optLong("recorded_by", 0)));
            values.put("created_at", record.optString("created_at"));
            values.put("updated_at", record.optString("updated_at"));
        } else if ("guardian_students".equals(entity)) {
            values.put("guardian_user_remote_id", record.optLong("guardian_user_id", 0));
            values.put("student_id", localIdForRemote("students", record.optLong("student_id", 0)));
            values.put("relationship", record.optString("relationship"));
            values.put("active", record.optInt("active", 1));
        }
        return values;
    }

    private long findLocalId(String table, JSONObject record) {
        String sql = null;
        String[] args = null;
        if ("students".equals(table)) {
            sql = "SELECT id FROM students WHERE rut=?";
            args = new String[]{record.optString("rut")};
        } else if ("users".equals(table) && supportedLocalRole(record.optString("role"))) {
            sql = "SELECT id FROM users WHERE lower(email)=lower(?) OR rut=?";
            args = new String[]{record.optString("email"), record.optString("rut")};
        } else if ("courses".equals(table)) {
            sql = "SELECT id FROM courses WHERE name=? AND level=? AND academic_year=? " +
                    "AND COALESCE(teacher_id,0)=? LIMIT 1";
            args = new String[]{record.optString("name"), record.optString("level"),
                    record.optString("academic_year"),
                    String.valueOf(localUserId(record.optLong("teacher_id", 0)))};
        } else if ("enrollments".equals(table)) {
            sql = "SELECT id FROM enrollments WHERE student_id=? AND course_id=? AND academic_year=? LIMIT 1";
            args = new String[]{String.valueOf(localIdForRemote("students", record.optLong("student_id", 0))),
                    String.valueOf(localIdForRemote("courses", record.optLong("course_id", 0))),
                    record.optString("academic_year")};
        } else if ("attendance".equals(table)) {
            sql = "SELECT id FROM attendance WHERE student_id=? AND course_id=? AND attendance_date=? LIMIT 1";
            args = new String[]{String.valueOf(localIdForRemote("students", record.optLong("student_id", 0))),
                    String.valueOf(localIdForRemote("courses", record.optLong("course_id", 0))),
                    record.optString("attendance_date")};
        } else if ("guardian_students".equals(table)) {
            sql = "SELECT id FROM guardian_students WHERE guardian_user_remote_id=? AND student_id=? LIMIT 1";
            args = new String[]{String.valueOf(record.optLong("guardian_user_id", 0)),
                    String.valueOf(localIdForRemote("students", record.optLong("student_id", 0)))};
        }
        if (sql == null) return 0;
        List<Map<String, String>> rows = query(sql, args);
        return rows.isEmpty() ? 0 : Long.parseLong(value(rows.get(0), "id"));
    }

    private long localUserId(long remoteId) {
        if (remoteId <= 0) return 0;
        List<Map<String, String>> rows = query("SELECT id FROM users WHERE remote_id=?",
                String.valueOf(remoteId));
        if (!rows.isEmpty()) return Long.parseLong(value(rows.get(0), "id"));
        ContentValues placeholder = new ContentValues();
        placeholder.put("rut", "SYNC-" + remoteId);
        placeholder.put("full_name", "Usuario sincronizado " + remoteId);
        placeholder.put("email", "sync-" + remoteId + "@educontrol.invalid");
        placeholder.put("password_hash", "remote-only");
        placeholder.put("role", "profesor");
        placeholder.put("active", 1);
        placeholder.put("remote_id", remoteId);
        placeholder.put("auth_source", "remote");
        return insert("users", placeholder);
    }

    private long ensureLocalUser(long remoteId) {
        return localUserId(remoteId);
    }

    private long localIdForRemote(String table, long remoteId) {
        if (remoteId <= 0) return 0;
        List<Map<String, String>> rows = query("SELECT id FROM " + table + " WHERE remote_id=?",
                String.valueOf(remoteId));
        return rows.isEmpty() ? 0 : Long.parseLong(value(rows.get(0), "id"));
    }

    private boolean hasPendingOperation(String entity, long localId) {
        if (localId <= 0) return false;
        return !query("SELECT id FROM sync_outbox WHERE entity_type=? AND local_id=? " +
                        "AND status IN ('pending','conflict','failed')",
                entity, String.valueOf(localId)).isEmpty();
    }

    private boolean supportedLocalRole(String role) {
        return java.util.Arrays.asList("admin", "profesor", "estudiante").contains(role);
    }

    private String tableForRemoteEntity(String entity) {
        if ("users".equals(entity)) return "users";
        if ("students".equals(entity)) return "students";
        if ("courses".equals(entity)) return "courses";
        if ("enrollments".equals(entity)) return "enrollments";
        if ("attendance".equals(entity)) return "attendance";
        if ("guardian_students".equals(entity)) return "guardian_students";
        throw new IllegalArgumentException("Entidad remota desconocida: " + entity);
    }

    private String tableForOperation(String entity) {
        if ("professor".equals(entity)) return "users";
        if ("student".equals(entity)) return "students";
        if ("course".equals(entity)) return "courses";
        if ("enrollment".equals(entity)) return "enrollments";
        if ("attendance".equals(entity)) return "attendance";
        if ("users".equals(entity) || "students".equals(entity) || "courses".equals(entity) ||
                "enrollments".equals(entity)) return entity;
        throw new IllegalArgumentException("Tipo de operación desconocido: " + entity);
    }

    private String entityForTable(String table) {
        return "users".equals(table) ? "professor" : "students".equals(table) ? "student" :
                "courses".equals(table) ? "course" : "enrollments".equals(table) ? "enrollment" :
                        "attendance".equals(table) ? "attendance" : table;
    }

    private long longValue(String value) {
        if (value == null || value.isEmpty()) return 0;
        try {
            return Long.parseLong(value);
        } catch (NumberFormatException ignored) {
            return 0;
        }
    }

    private String value(Map<String, String> row, String key) {
        String result = row.get(key);
        return result == null ? "" : result;
    }

    private String nowTimestamp() {
        return new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.ROOT).format(new Date());
    }

    static final class PendingOperation {
        final String operationId;
        final String entityType;
        final long localId;
        final long baseVersion;
        final JSONObject payload;

        PendingOperation(String operationId, String entityType, long localId,
                         long baseVersion, JSONObject payload) {
            this.operationId = operationId;
            this.entityType = entityType;
            this.localId = localId;
            this.baseVersion = baseVersion;
            this.payload = payload;
        }
    }

    static final class SyncDependencyException extends RuntimeException { }

    @Override
    public void onConfigure(SQLiteDatabase db) {
        db.setForeignKeyConstraintsEnabled(true);
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE users (" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT, rut TEXT UNIQUE NOT NULL, " +
                "full_name TEXT NOT NULL, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, " +
                "role TEXT NOT NULL CHECK(role IN ('admin','profesor','estudiante')), " +
                "active INTEGER NOT NULL DEFAULT 1, created_at TEXT DEFAULT CURRENT_TIMESTAMP, " +
                "remote_id INTEGER UNIQUE, sync_version INTEGER NOT NULL DEFAULT 0, " +
                "auth_source TEXT NOT NULL DEFAULT 'local')");
        db.execSQL("CREATE TABLE students (" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT, rut TEXT UNIQUE NOT NULL, " +
                "first_name TEXT NOT NULL, last_name TEXT NOT NULL, email TEXT, " +
                "status TEXT NOT NULL DEFAULT 'activo' CHECK(status IN ('activo','inactivo')), " +
                "inscription_date TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP, " +
                "remote_id INTEGER UNIQUE, sync_version INTEGER NOT NULL DEFAULT 0)");
        db.execSQL("CREATE TABLE courses (" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, level TEXT NOT NULL, " +
                "academic_year TEXT NOT NULL, teacher_id INTEGER REFERENCES users(id), " +
                "status TEXT NOT NULL DEFAULT 'activo' CHECK(status IN ('activo','inactivo')), " +
                "created_at TEXT DEFAULT CURRENT_TIMESTAMP, remote_id INTEGER UNIQUE, " +
                "sync_version INTEGER NOT NULL DEFAULT 0)");
        db.execSQL("CREATE TABLE enrollments (" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER NOT NULL REFERENCES students(id), " +
                "course_id INTEGER NOT NULL REFERENCES courses(id), academic_year TEXT NOT NULL, " +
                "status TEXT NOT NULL DEFAULT 'activo' CHECK(status IN ('activo','inactivo')), " +
                "enrolled_at TEXT DEFAULT CURRENT_TIMESTAMP, remote_id INTEGER UNIQUE, " +
                "sync_version INTEGER NOT NULL DEFAULT 0, UNIQUE(student_id,course_id,academic_year))");
        db.execSQL("CREATE TABLE attendance (" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER NOT NULL REFERENCES students(id), " +
                "course_id INTEGER NOT NULL REFERENCES courses(id), attendance_date TEXT NOT NULL, " +
                "status TEXT NOT NULL CHECK(status IN ('Presente','Ausente','Atrasado','Justificado')), " +
                "observation TEXT, recorded_by INTEGER NOT NULL REFERENCES users(id), " +
                "created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP, " +
                "remote_id INTEGER UNIQUE, sync_version INTEGER NOT NULL DEFAULT 0, " +
                "UNIQUE(student_id,course_id,attendance_date))");
        db.execSQL("CREATE TABLE audit_log (" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER REFERENCES users(id), " +
                "entity_type TEXT NOT NULL, entity_id INTEGER, action TEXT NOT NULL, details TEXT, " +
                "created_at TEXT DEFAULT CURRENT_TIMESTAMP)");
        db.execSQL("CREATE INDEX idx_attendance_date ON attendance(attendance_date)");
        db.execSQL("CREATE INDEX idx_enrollments_course ON enrollments(course_id)");
        db.execSQL("CREATE INDEX idx_courses_teacher ON courses(teacher_id)");
        createSyncTables(db);
        seed(db);
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        if (oldVersion < 2) {
            addColumnIfMissing(db, "users", "remote_id", "INTEGER");
            addColumnIfMissing(db, "users", "sync_version", "INTEGER NOT NULL DEFAULT 0");
            addColumnIfMissing(db, "users", "auth_source", "TEXT NOT NULL DEFAULT 'local'");
            addColumnIfMissing(db, "students", "remote_id", "INTEGER");
            addColumnIfMissing(db, "students", "sync_version", "INTEGER NOT NULL DEFAULT 0");
            addColumnIfMissing(db, "courses", "remote_id", "INTEGER");
            addColumnIfMissing(db, "courses", "sync_version", "INTEGER NOT NULL DEFAULT 0");
            addColumnIfMissing(db, "enrollments", "remote_id", "INTEGER");
            addColumnIfMissing(db, "enrollments", "sync_version", "INTEGER NOT NULL DEFAULT 0");
            addColumnIfMissing(db, "attendance", "remote_id", "INTEGER");
            addColumnIfMissing(db, "attendance", "sync_version", "INTEGER NOT NULL DEFAULT 0");
            createSyncTables(db);
        }
        if (oldVersion < 3) {
            addColumnIfMissing(db, "remote_accounts", "password_hash", "TEXT");
        }
        if (oldVersion < 4) {
            addColumnIfMissing(db, "sync_outbox", "actor_remote_id", "INTEGER NOT NULL DEFAULT 0");
        }
    }

    void backupBeforeUpgrade() {
        File source = context.getDatabasePath(DATABASE_NAME);
        if (!source.exists()) return;

        android.database.sqlite.SQLiteDatabase existing = android.database.sqlite.SQLiteDatabase.openDatabase(
                source.getAbsolutePath(), null, android.database.sqlite.SQLiteDatabase.OPEN_READONLY);
        int version;
        try {
            version = existing.getVersion();
        } finally {
            existing.close();
        }
        if (version >= DATABASE_VERSION) return;

        File backupDir = new File(context.getNoBackupFilesDir(), "database-backups");
        if (!backupDir.exists() && !backupDir.mkdirs()) {
            throw new IllegalStateException("No se pudo crear el directorio de respaldo local.");
        }
        File backup = new File(backupDir, "educontrol-mobile-v" + version + "-before-v" + DATABASE_VERSION + ".db");
        if (backup.exists()) return;
        copyFile(source, backup);
        copySidecar(new File(source.getAbsolutePath() + "-wal"), new File(backup.getAbsolutePath() + "-wal"));
        copySidecar(new File(source.getAbsolutePath() + "-shm"), new File(backup.getAbsolutePath() + "-shm"));
    }

    private void copySidecar(File source, File target) {
        if (source.exists()) copyFile(source, target);
    }

    private void copyFile(File source, File target) {
        try (FileInputStream input = new FileInputStream(source);
             FileOutputStream output = new FileOutputStream(target)) {
            byte[] buffer = new byte[8192];
            int count;
            while ((count = input.read(buffer)) != -1) output.write(buffer, 0, count);
            output.getFD().sync();
        } catch (IOException error) {
            throw new IllegalStateException("No se pudo respaldar la base de datos local.", error);
        }
    }

    private void addColumnIfMissing(SQLiteDatabase db, String table, String column, String definition) {
        try (Cursor cursor = db.rawQuery("PRAGMA table_info(" + table + ")", null)) {
            int nameIndex = cursor.getColumnIndexOrThrow("name");
            while (cursor.moveToNext()) {
                if (column.equals(cursor.getString(nameIndex))) return;
            }
        }
        db.execSQL("ALTER TABLE " + table + " ADD COLUMN " + column + " " + definition);
    }

    private void createSyncTables(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE IF NOT EXISTS remote_accounts (" +
                "remote_id INTEGER PRIMARY KEY, rut TEXT, full_name TEXT NOT NULL, " +
                "email TEXT NOT NULL, role TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, " +
                "password_hash TEXT)");
        db.execSQL("CREATE TABLE IF NOT EXISTS guardian_students (" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT, remote_id INTEGER UNIQUE, " +
                "sync_version INTEGER NOT NULL DEFAULT 0, guardian_user_remote_id INTEGER NOT NULL, " +
                "student_id INTEGER NOT NULL REFERENCES students(id), relationship TEXT, " +
                "active INTEGER NOT NULL DEFAULT 1, UNIQUE(guardian_user_remote_id, student_id))");
        db.execSQL("CREATE TABLE IF NOT EXISTS sync_state (" +
                "key TEXT PRIMARY KEY, value TEXT NOT NULL)");
        db.execSQL("CREATE TABLE IF NOT EXISTS sync_outbox (" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT, operation_id TEXT UNIQUE NOT NULL, " +
                "entity_type TEXT NOT NULL, local_id INTEGER NOT NULL, base_version INTEGER NOT NULL DEFAULT 0, " +
                "actor_remote_id INTEGER NOT NULL DEFAULT 0, " +
                "payload_ciphertext TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', " +
                "last_error TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, " +
                "updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(entity_type, local_id))");
        db.execSQL("CREATE TABLE IF NOT EXISTS sync_conflicts (" +
                "operation_id TEXT PRIMARY KEY, entity_type TEXT NOT NULL, local_id INTEGER NOT NULL, " +
                "server_version INTEGER NOT NULL, server_data TEXT NOT NULL, message TEXT NOT NULL, " +
                "created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_sync_outbox_status ON sync_outbox(status, id)");
    }

    private void seed(SQLiteDatabase db) {
        long adminId = seedUser(db, "11111111-1", "Administrador General",
                "admin@educontrol.cl", "admin123", "admin");
        long teacherId = seedUser(db, "22222222-2", "Prof. Laura Gómez",
                "profesor@educontrol.cl", "profesor123", "profesor");
        seedUser(db, "33333333-3", "Ana Torres",
                "estudiante@educontrol.cl", "estudiante123", "estudiante");

        ContentValues course = new ContentValues();
        course.put("name", "Matemática I");
        course.put("level", "Primer Año");
        course.put("academic_year", currentYear());
        course.put("teacher_id", teacherId);
        course.put("status", "activo");
        long courseId = db.insertWithOnConflict("courses", null, course, SQLiteDatabase.CONFLICT_IGNORE);

        ContentValues student = new ContentValues();
        student.put("rut", "33333333-3");
        student.put("first_name", "Ana");
        student.put("last_name", "Torres");
        student.put("email", "estudiante@educontrol.cl");
        student.put("status", "activo");
        student.put("inscription_date", today());
        long studentId = db.insertWithOnConflict("students", null, student, SQLiteDatabase.CONFLICT_IGNORE);
        if (studentId == -1) {
            try (Cursor cursor = db.rawQuery("SELECT id FROM students WHERE rut = ?", new String[]{"33333333-3"})) {
                if (cursor.moveToFirst()) studentId = cursor.getLong(0);
            }
        }
        if (courseId == -1) {
            try (Cursor cursor = db.rawQuery("SELECT id FROM courses WHERE name = ?", new String[]{"Matemática I"})) {
                if (cursor.moveToFirst()) courseId = cursor.getLong(0);
            }
        }
        if (courseId > 0 && studentId > 0) {
            ContentValues enrollment = new ContentValues();
            enrollment.put("student_id", studentId);
            enrollment.put("course_id", courseId);
            enrollment.put("academic_year", currentYear());
            enrollment.put("status", "activo");
            db.insertWithOnConflict("enrollments", null, enrollment, SQLiteDatabase.CONFLICT_IGNORE);
        }

        ContentValues audit = new ContentValues();
        audit.put("user_id", adminId);
        audit.put("entity_type", "system");
        audit.put("action", "initial_setup");
        audit.put("details", "Base de datos local creada");
        db.insert("audit_log", null, audit);
    }

    private long seedUser(SQLiteDatabase db, String rut, String name, String email,
                          String password, String role) {
        try (Cursor cursor = db.rawQuery("SELECT id FROM users WHERE email = ?", new String[]{email})) {
            if (cursor.moveToFirst()) return cursor.getLong(0);
        }
        ContentValues values = new ContentValues();
        values.put("rut", rut);
        values.put("full_name", name);
        values.put("email", email);
        values.put("password_hash", hashPassword(password));
        values.put("role", role);
        values.put("active", 1);
        return db.insertOrThrow("users", null, values);
    }

    private String today() {
        return new SimpleDateFormat("yyyy-MM-dd", Locale.ROOT).format(new Date());
    }

    private String currentYear() {
        return new SimpleDateFormat("yyyy", Locale.ROOT).format(new Date());
    }

    List<Map<String, String>> query(String sql, String... args) {
        List<Map<String, String>> rows = new ArrayList<>();
        try (Cursor cursor = getReadableDatabase().rawQuery(sql, args)) {
            while (cursor.moveToNext()) {
                Map<String, String> row = new LinkedHashMap<>();
                for (int i = 0; i < cursor.getColumnCount(); i++) {
                    row.put(cursor.getColumnName(i), cursor.isNull(i) ? null : cursor.getString(i));
                }
                rows.add(row);
            }
        }
        return rows;
    }

    long insert(String table, ContentValues values) {
        return getWritableDatabase().insertOrThrow(table, null, values);
    }

    int update(String table, ContentValues values, String where, String... args) {
        return getWritableDatabase().update(table, values, where, args);
    }

    void addAudit(long userId, String entityType, long entityId, String action, String details) {
        ContentValues values = new ContentValues();
        values.put("user_id", userId);
        values.put("entity_type", entityType);
        values.put("entity_id", entityId);
        values.put("action", action);
        values.put("details", details);
        insert("audit_log", values);
    }

    static String hashPassword(String password) {
        byte[] salt = new byte[16];
        new SecureRandom().nextBytes(salt);
        byte[] hash = derive(password, salt, PASSWORD_ITERATIONS);
        return "pbkdf2$" + PASSWORD_ITERATIONS + "$" +
                Base64.encodeToString(salt, Base64.NO_WRAP) + "$" +
                Base64.encodeToString(hash, Base64.NO_WRAP);
    }

    private static boolean verifyPassword(String password, String stored) {
        if (password == null || stored == null) return false;
        String[] parts = stored.split("\\$", -1);
        if (parts.length != 4 || !"pbkdf2".equals(parts[0])) return false;
        try {
            int iterations = Integer.parseInt(parts[1]);
            byte[] salt = Base64.decode(parts[2], Base64.NO_WRAP);
            byte[] expected = Base64.decode(parts[3], Base64.NO_WRAP);
            return MessageDigest.isEqual(expected, derive(password, salt, iterations));
        } catch (IllegalArgumentException error) {
            return false;
        }
    }

    private static byte[] derive(String password, byte[] salt, int iterations) {
        PBEKeySpec spec = new PBEKeySpec(password.toCharArray(), salt, iterations, 256);
        try {
            return SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).getEncoded();
        } catch (GeneralSecurityException error) {
            throw new IllegalStateException("No se pudo verificar la contraseña.", error);
        } finally {
            spec.clearPassword();
        }
    }

    static final class User {
        final long id;
        final long remoteId;
        final String rut;
        final String fullName;
        final String email;
        final String role;

        User(long id, long remoteId, String rut, String fullName, String email, String role) {
            this.id = id;
            this.remoteId = remoteId;
            this.rut = rut;
            this.fullName = fullName;
            this.email = email;
            this.role = role;
        }
    }
}
