package app.zerodrop.mobile;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.Base64;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Native Scoped-Storage-safe local file writer for Android (API 24-36).
 * - Android 10-16 (API 29+): writes directly into public Documents/<subfolder> via MediaStore.Files
 *   with IS_PENDING atomicity and zero storage permissions.
 * - Android 7-9 (API 24-28): writes directly into Environment.DIRECTORY_DOCUMENTS/<subfolder> when
 *   WRITE_EXTERNAL_STORAGE is granted, rejecting cleanly otherwise so JS falls back to the in-app Vault.
 * Supports single-shot small files and OOM-safe chunked streaming for large files (50-200 MB+).
 */
@CapacitorPlugin(name = "ZeroDropLocalSave")
public class LocalSavePlugin extends Plugin {

    private static final class SaveSession {
        final OutputStream out;
        final Uri mediaUri;
        final File legacyFile;
        final String displayName;
        final String relativeFolder;

        SaveSession(OutputStream out, Uri mediaUri, File legacyFile, String displayName, String relativeFolder) {
            this.out = out;
            this.mediaUri = mediaUri;
            this.legacyFile = legacyFile;
            this.displayName = displayName;
            this.relativeFolder = relativeFolder;
        }
    }

    private final ExecutorService ioExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "zerodrop-local-save");
        t.setDaemon(true);
        return t;
    });
    private final ConcurrentHashMap<String, SaveSession> sessions = new ConcurrentHashMap<>();

    @PluginMethod
    public void saveFile(PluginCall call) {
        String rawFilename = call.getString("filename");
        String rawSubfolder = call.getString("subfolder", "ZeroDrop");
        String rawMime = call.getString("mimeType", "application/octet-stream");
        String base64Data = call.getString("base64Data");
        if (rawFilename == null || rawFilename.trim().isEmpty()) {
            call.reject("Missing filename");
            return;
        }
        if (base64Data == null) {
            call.reject("Missing file data");
            return;
        }

        final String safeName = sanitizeFilename(rawFilename);
        final String safeSubfolder = sanitizeSubfolderPath(rawSubfolder);
        final String safeMime = (rawMime == null || rawMime.trim().isEmpty())
            ? "application/octet-stream"
            : rawMime.trim();

        ioExecutor.execute(() -> {
            SaveSession session = null;
            try {
                session = openSessionInternal(getContext(), safeName, safeSubfolder, safeMime);
                byte[] decoded = Base64.decode(base64Data, Base64.DEFAULT);
                session.out.write(decoded);
                session.out.flush();
                JSObject res = finalizeSessionInternal(getContext(), session);
                session = null;
                call.resolve(res);
            } catch (Exception e) {
                if (session != null) {
                    abortSessionInternal(getContext(), session);
                }
                call.reject("Native local save failed: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void beginSave(PluginCall call) {
        String rawFilename = call.getString("filename");
        String rawSubfolder = call.getString("subfolder", "ZeroDrop");
        String rawMime = call.getString("mimeType", "application/octet-stream");
        if (rawFilename == null || rawFilename.trim().isEmpty()) {
            call.reject("Missing filename");
            return;
        }

        final String safeName = sanitizeFilename(rawFilename);
        final String safeSubfolder = sanitizeSubfolderPath(rawSubfolder);
        final String safeMime = (rawMime == null || rawMime.trim().isEmpty())
            ? "application/octet-stream"
            : rawMime.trim();

        ioExecutor.execute(() -> {
            try {
                SaveSession session = openSessionInternal(getContext(), safeName, safeSubfolder, safeMime);
                String sessionId = UUID.randomUUID().toString();
                sessions.put(sessionId, session);
                JSObject res = new JSObject();
                res.put("sessionId", sessionId);
                res.put("displayName", session.displayName);
                res.put("relativeFolder", session.relativeFolder);
                call.resolve(res);
            } catch (Exception e) {
                call.reject("Failed to open local save stream: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void writeChunk(PluginCall call) {
        String sessionId = call.getString("sessionId");
        String base64Chunk = call.getString("base64Chunk");
        if (sessionId == null || base64Chunk == null) {
            call.reject("Missing sessionId or chunk data");
            return;
        }

        ioExecutor.execute(() -> {
            SaveSession session = sessions.get(sessionId);
            if (session == null) {
                call.reject("Save session not found");
                return;
            }
            try {
                byte[] bytes = Base64.decode(base64Chunk, Base64.DEFAULT);
                session.out.write(bytes);
                call.resolve();
            } catch (Exception e) {
                sessions.remove(sessionId);
                abortSessionInternal(getContext(), session);
                call.reject("Failed to write local save chunk: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void finishSave(PluginCall call) {
        String sessionId = call.getString("sessionId");
        if (sessionId == null) {
            call.reject("Missing sessionId");
            return;
        }

        ioExecutor.execute(() -> {
            SaveSession session = sessions.remove(sessionId);
            if (session == null) {
                call.reject("Save session not found");
                return;
            }
            try {
                session.out.flush();
                JSObject res = finalizeSessionInternal(getContext(), session);
                call.resolve(res);
            } catch (Exception e) {
                abortSessionInternal(getContext(), session);
                call.reject("Failed to finalize local save: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void abortSave(PluginCall call) {
        String sessionId = call.getString("sessionId");
        if (sessionId == null) {
            call.resolve();
            return;
        }

        ioExecutor.execute(() -> {
            SaveSession session = sessions.remove(sessionId);
            if (session != null) {
                abortSessionInternal(getContext(), session);
            }
            call.resolve();
        });
    }

    @Override
    protected void handleOnDestroy() {
        for (SaveSession session : sessions.values()) {
            abortSessionInternal(getContext(), session);
        }
        sessions.clear();
        ioExecutor.shutdownNow();
        super.handleOnDestroy();
    }

    @SuppressWarnings("deprecation")
    private SaveSession openSessionInternal(
        Context ctx,
        String safeName,
        String safeSubfolder,
        String safeMime
    ) throws Exception {
        String relFolder = Environment.DIRECTORY_DOCUMENTS + "/" + safeSubfolder;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, safeName);
            values.put(MediaStore.MediaColumns.MIME_TYPE, safeMime);
            values.put(MediaStore.MediaColumns.RELATIVE_PATH, relFolder);
            values.put(MediaStore.MediaColumns.IS_PENDING, 1);

            ContentResolver cr = ctx.getContentResolver();
            Uri collection = MediaStore.Files.getContentUri("external");
            Uri itemUri = cr.insert(collection, values);
            if (itemUri == null) {
                throw new RuntimeException("MediaStore insert returned null");
            }
            try {
                OutputStream out = cr.openOutputStream(itemUri, "w");
                if (out == null) {
                    throw new RuntimeException("Cannot open MediaStore output stream");
                }
                String resolvedName = queryDisplayName(cr, itemUri, safeName);
                return new SaveSession(out, itemUri, null, resolvedName, relFolder);
            } catch (Exception e) {
                try {
                    cr.delete(itemUri, null, null);
                } catch (Exception ignored) {
                    // ignore cleanup error
                }
                throw e;
            }
        }

        // Android 7-9 (API 24-28): require WRITE_EXTERNAL_STORAGE before touching public Documents
        if (
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.WRITE_EXTERNAL_STORAGE)
                != PackageManager.PERMISSION_GRANTED
        ) {
            throw new SecurityException("WRITE_EXTERNAL_STORAGE permission not granted");
        }

        File docsRoot = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOCUMENTS);
        File targetDir = new File(docsRoot, safeSubfolder);
        if (!targetDir.exists() && !targetDir.mkdirs()) {
            throw new RuntimeException("Cannot create Documents target directory");
        }

        File outFile = createUniqueFileExclusive(targetDir, safeName);
        OutputStream out = new FileOutputStream(outFile, false);
        return new SaveSession(out, null, outFile, outFile.getName(), relFolder);
    }

    private JSObject finalizeSessionInternal(Context ctx, SaveSession session) throws Exception {
        try {
            session.out.close();
        } catch (Exception e) {
            throw e;
        }
        String uriStr = "";
        String finalName = session.displayName;
        if (session.mediaUri != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContentResolver cr = ctx.getContentResolver();
            ContentValues done = new ContentValues();
            done.put(MediaStore.MediaColumns.IS_PENDING, 0);
            cr.update(session.mediaUri, done, null, null);
            finalName = queryDisplayName(cr, session.mediaUri, session.displayName);
            uriStr = session.mediaUri.toString();
        } else if (session.legacyFile != null) {
            uriStr = Uri.fromFile(session.legacyFile).toString();
        }

        JSObject res = new JSObject();
        res.put("savedName", finalName);
        res.put("uri", uriStr);
        res.put("relativeFolder", session.relativeFolder);
        return res;
    }

    private void abortSessionInternal(Context ctx, SaveSession session) {
        try {
            session.out.close();
        } catch (Exception ignored) {
            // ignore
        }
        if (session.mediaUri != null && ctx != null) {
            try {
                ctx.getContentResolver().delete(session.mediaUri, null, null);
            } catch (Exception ignored) {
                // ignore
            }
        }
        if (session.legacyFile != null && session.legacyFile.exists()) {
            //noinspection ResultOfMethodCallIgnored
            session.legacyFile.delete();
        }
    }

    private static String queryDisplayName(ContentResolver cr, Uri uri, String fallback) {
        try (Cursor c = cr.query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                int idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0 && !c.isNull(idx)) {
                    String name = c.getString(idx);
                    if (name != null && !name.trim().isEmpty()) return name.trim();
                }
            }
        } catch (Exception ignored) {
            // fallback
        }
        return fallback;
    }

    private static File createUniqueFileExclusive(File dir, String initialName) throws Exception {
        int dot = initialName.lastIndexOf('.');
        boolean hasExt = dot > 0 && initialName.length() - dot <= 16;
        String stem = hasExt ? initialName.substring(0, dot) : initialName;
        String ext = hasExt ? initialName.substring(dot) : "";

        File candidate = new File(dir, initialName);
        int counter = 1;
        while (!candidate.createNewFile()) {
            candidate = new File(dir, stem + " (" + counter++ + ")" + ext);
            if (counter > 9999) {
                throw new RuntimeException("Too many filename collisions");
            }
        }
        return candidate;
    }

    private static String sanitizeSubfolderPath(String raw) {
        String normalized = (raw == null ? "ZeroDrop" : raw).replace('\\', '/');
        String[] rawParts = normalized.split("/");
        List<String> clean = new ArrayList<>();
        for (String part : rawParts) {
            String seg = part
                .replaceAll("[<>:\"/\\\\|?*\\x00-\\x1F\\x7F]", "_")
                .trim()
                .replaceAll("^\\.+|[. ]+$", "")
                .trim();
            if (!seg.isEmpty() && !".".equals(seg) && !"..".equals(seg)) {
                clean.add(seg.length() > 80 ? seg.substring(0, 80) : seg);
            }
        }
        if (clean.isEmpty()) return "ZeroDrop";
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < clean.size(); i++) {
            if (i > 0) sb.append('/');
            sb.append(clean.get(i));
        }
        return sb.toString();
    }

    private static String sanitizeFilename(String name) {
        String cleaned = (name == null ? "zerodrop-file" : name)
            .replaceAll("[<>:\"/\\\\|?*\\x00-\\x1F\\x7F]", "_")
            .trim()
            .replaceAll("^\\.+|[. ]+$", "")
            .trim();
        if (cleaned.isEmpty() || ".".equals(cleaned) || "..".equals(cleaned)) {
            return "zerodrop-file";
        }
        return cleaned;
    }
}
