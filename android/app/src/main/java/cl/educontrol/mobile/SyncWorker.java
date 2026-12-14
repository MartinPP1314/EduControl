package cl.educontrol.mobile;

import android.content.Context;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

import org.json.JSONObject;

import java.io.IOException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;

public final class SyncWorker extends Worker {
    private static final Object SYNC_LOCK = new Object();

    public SyncWorker(@NonNull Context context, @NonNull WorkerParameters parameters) {
        super(context, parameters);
    }

    @NonNull
    @Override
    public Result doWork() {
        synchronized (SYNC_LOCK) {
            return performSync();
        }
    }

    private Result performSync() {
        LocalDatabase database = new LocalDatabase(getApplicationContext());
        try {
            if (database.getSyncValue("access_token") == null ||
                    database.getSyncValue("refresh_token") == null) return Result.failure();
            String accountId = database.getSyncValue("account_remote_id");
            if (accountId == null) return Result.failure();
            long actorRemoteId = Long.parseLong(accountId);

            JSONObject pull = ApiClient.requestAuthenticated(database, "GET",
                    "/api/v1/sync/pull?cursor=" + encode(cursor(database)), null);
            database.applyPull(pull);

            for (LocalDatabase.PendingOperation pending : database.pendingOperations(actorRemoteId)) {
                try {
                    JSONObject operation = database.buildApiOperation(pending);
                    JSONObject response = ApiClient.requestAuthenticated(database, "POST",
                            "/api/v1/sync/push", wrapOperation(operation));
                    database.acceptOperation(pending.operationId, response);
                } catch (ApiClient.ApiException error) {
                    if (error.statusCode == 409) {
                        JSONObject details = error.body.optJSONObject("details");
                        database.markOperationFailed(pending.operationId, "conflict",
                                error.getMessage(), details);
                        continue;
                    }
                    if (error.statusCode >= 400 && error.statusCode < 500) {
                        database.markOperationFailed(pending.operationId, "failed",
                                error.getMessage(), null);
                        continue;
                    }
                    throw error;
                } catch (LocalDatabase.SyncDependencyException error) {
                    return Result.retry();
                }
            }

            JSONObject finalPull = ApiClient.requestAuthenticated(database, "GET",
                    "/api/v1/sync/pull?cursor=" + encode(cursor(database)), null);
            database.applyPull(finalPull);
            database.clearSyncValue("last_sync_error");
            return Result.success();
        } catch (IOException error) {
            recordError(database, error);
            return Result.retry();
        } catch (ApiClient.ApiException error) {
            recordError(database, error);
            if (error.statusCode >= 500) return Result.retry();
            return Result.failure();
        } catch (RuntimeException error) {
            Log.e("EduControlSync", "Falló la sincronización local.", error);
            recordError(database, error);
            return Result.failure();
        } finally {
            database.close();
        }
    }

    private String cursor(LocalDatabase database) {
        String cursor = database.getSyncValue("cursor");
        return cursor == null ? "0" : cursor;
    }

    private JSONObject wrapOperation(JSONObject operation) throws IOException {
        try {
            return new JSONObject().put("operation", operation);
        } catch (org.json.JSONException error) {
            throw new IOException("No se pudo preparar la operación de sincronización.", error);
        }
    }

    private void recordError(LocalDatabase database, Exception error) {
        try {
            String message = error.getMessage();
            database.putSyncValue("last_sync_error",
                    message == null || message.isEmpty() ? error.toString() : message);
        } catch (RuntimeException storageError) {
            Log.e("EduControlSync", "No se pudo guardar el error de sincronización.", storageError);
        }
    }

    private String encode(String value) throws IOException {
        return URLEncoder.encode(value, StandardCharsets.UTF_8.name());
    }
}
