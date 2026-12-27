package app.zerodrop.mobile;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.Base64;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Native Scoped-Storage-safe local file writer for Android (API 24-36).
 * - Android 11-16 (API 30+): writes directly into public Documents/<subfolder> via MediaStore.Files
 *   with IS_PENDING atomicity and zero storage permissions.
 * - Android 10 (API 29): writes directly into Environment.DIRECTORY_DOCUMENTS/<subfolder> when
 *   requestLegacyExternalStorage is active and WRITE_EXTERNAL_STORAGE is granted; otherwise routes
 *   image/video/audio cleanly to MediaStore.Images/Video/Audio (Pictures/Movies/Music/<subfolder>)
 *   and non-media to MediaStore.Files Documents/<subfolder> with zero storage permissions.
 * - Android 7-9 (API 24-28): requests WRITE_EXTERNAL_STORAGE cleanly via Capacitor permission callback
 *   before writing into Environment.DIRECTORY_DOCUMENTS/<subfolder>, rejecting cleanly if denied.
 * Supports single-shot small files, OOM-safe chunked streaming, and idle session TTL reaping.
 */
@CapacitorPlugin(
    name = "ZeroDropLocalSave",
    permissions = {
        @Permission(
            alias = "storage",
            strings = { Manifest.permission.WRITE_EXTERNAL_STORAGE }
        )
    }
)
public class LocalSavePlugin extends Plugin {

    private static final long SESSION_TTL_MS = 5L * 60L * 1000L;

    private static final class SaveSession {
        final OutputStream out;
        final Uri mediaUri;
        final File legacyFile;
        final String displayName;
        final String relativeFolder;
        final AtomicBoolean aborted = new AtomicBoolean(false);
        volatile boolean finalized = false;
        volatile long lastActivityMs;

        SaveSession(OutputStream out, Uri mediaUri, File legacyFile, String displayName, String relativeFolder) {
            this.out = out;
            this.mediaUri = mediaUri;
            this.legacyFile = legacyFile;
            this.displayName = displayName;
            this.relativeFolder = relativeFolder;
            this.lastActivityMs = System.currentTimeMillis();
        }

        void touch() {
            this.lastActivityMs = System.currentTimeMillis();
        }
    }

    private final ExecutorService ioExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "zerodrop-local-save");
        t.setDaemon(true);
        return t;
    });
    private final ConcurrentHashMap<String, SaveSession> sessions = new ConcurrentHashMap<>();
    private volatile boolean storageDeniedOnQ = false;

    @PluginMethod
    public void saveFile(PluginCall call) {
        String rawFilename = call.getString("filename");
        String base64Data = call.getString("base64Data");
        if (rawFilename == null || rawFilename.trim().isEmpty()) {
            call.reject("Missing filename");
            return;
        }
        if (base64Data == null) {
            call.reject("Missing file data");
            return;
        }
        if (maybeRequestStoragePermission(call, rawFilename, call.getString("mimeType", "application/octet-stream"))) {
            return;
        }
        executeSaveFile(call);
    }

    @PluginMethod
    public void beginSave(PluginCall call) {
        String rawFilename = call.getString("filename");
        if (rawFilename == null || rawFilename.trim().isEmpty()) {
            call.reject("Missing filename");
            return;
        }
        if (maybeRequestStoragePermission(call, rawFilename, call.getString("mimeType", "application/octet-stream"))) {
            return;
        }
        executeBeginSave(call);
    }

    @PermissionCallback
    private void handleStoragePermission(PluginCall call) {
        if (call == null) return;
        boolean granted =
            getPermissionState("storage") == PermissionState.GRANTED ||
            hasWriteStoragePermission(getContext());

        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q && !granted) {
            call.reject("WRITE_EXTERNAL_STORAGE permission not granted");
            return;
        }
        if (Build.VERSION.SDK_INT == Build.VERSION_CODES.Q && !granted) {
            storageDeniedOnQ = true;
        }

        if ("beginSave".equals(call.getMethodName())) {
            executeBeginSave(call);
        } else {
            executeSaveFile(call);
        }
    }

    private boolean maybeRequestStoragePermission(PluginCall call, String rawFilename, String rawMime) {
        Context ctx = getContext();
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            if (!hasWriteStoragePermission(ctx)) {
                requestPermissionForAlias("storage", call, "handleStoragePermission");
                return true;
            }
            return false;
        }
        if (
            Build.VERSION.SDK_INT == Build.VERSION_CODES.Q &&
            Environment.isExternalStorageLegacy() &&
            !storageDeniedOnQ &&
            !hasWriteStoragePermission(ctx) &&
            !"other".equals(detectMediaKind(sanitizeFilename(rawFilename), rawMime))
        ) {
            requestPermissionForAlias("storage", call, "handleStoragePermission");
            return true;
        }
        return false;
    }

    private static boolean hasWriteStoragePermission(Context ctx) {
        return ctx != null &&
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.WRITE_EXTERNAL_STORAGE)
                == PackageManager.PERMISSION_GRANTED;
    }

    private void executeSaveFile(PluginCall call) {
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
            reapStaleSessions(getContext());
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

    private void executeBeginSave(PluginCall call) {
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
            reapStaleSessions(getContext());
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
                session.touch();
                byte[] bytes = Base64.decode(base64Chunk, Base64.DEFAULT);
                session.out.write(bytes);
                session.touch();
                call.resolve();
            } catch (Exception e) {
                sessions.remove(sessionId, session);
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

    private void reapStaleSessions(Context ctx) {
        long cutoff = System.currentTimeMillis() - SESSION_TTL_MS;
        for (Map.Entry<String, SaveSession> entry : sessions.entrySet()) {
            SaveSession session = entry.getValue();
            if (session != null && session.lastActivityMs < cutoff) {
                if (sessions.remove(entry.getKey(), session)) {
                    abortSessionInternal(ctx, session);
                }
            }
        }
    }

    @Override
    protected void handleOnDestroy() {
        ioExecutor.shutdownNow();
        for (String key : new ArrayList<>(sessions.keySet())) {
            SaveSession session = sessions.remove(key);
            if (session != null) {
                abortSessionInternal(getContext(), session);
            }
        }
        sessions.clear();
        super.handleOnDestroy();
    }

    @SuppressWarnings("deprecation")
    private SaveSession openSessionInternal(
        Context ctx,
        String safeName,
        String safeSubfolder,
        String safeMime
    ) throws Exception {
        // Android 11+ (API 30+): MediaStore.Files writes all MIME types cleanly to Documents/<subpath> with zero permissions.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            String relFolder = Environment.DIRECTORY_DOCUMENTS + "/" + safeSubfolder;
            return openMediaStoreSession(
                ctx,
                MediaStore.Files.getContentUri("external"),
                safeName,
                safeMime,
                relFolder
            );
        }

        // Android 10 (API 29):
        // 1) If requestLegacyExternalStorage is active & WRITE_EXTERNAL_STORAGE is granted, write straight to Documents/<subpath>.
        // 2) Otherwise (scoped storage or permission denied), route media to Images/Video/Audio MediaStore collections so API 29 never rejects Documents/.
        if (Build.VERSION.SDK_INT == Build.VERSION_CODES.Q) {
            if (Environment.isExternalStorageLegacy() && hasWriteStoragePermission(ctx)) {
                return openLegacyDocumentsSession(safeName, safeSubfolder);
            }
            String mediaKind = detectMediaKind(safeName, safeMime);
            Uri collection;
            String relFolder;
            if ("image".equals(mediaKind)) {
                collection = MediaStore.Images.Media.EXTERNAL_CONTENT_URI;
                relFolder = Environment.DIRECTORY_PICTURES + "/" + safeSubfolder;
            } else if ("video".equals(mediaKind)) {
                collection = MediaStore.Video.Media.EXTERNAL_CONTENT_URI;
                relFolder = Environment.DIRECTORY_MOVIES + "/" + safeSubfolder;
            } else if ("audio".equals(mediaKind)) {
                collection = MediaStore.Audio.Media.EXTERNAL_CONTENT_URI;
                relFolder = Environment.DIRECTORY_MUSIC + "/" + safeSubfolder;
            } else {
                collection = MediaStore.Files.getContentUri("external");
                relFolder = Environment.DIRECTORY_DOCUMENTS + "/" + safeSubfolder;
            }
            return openMediaStoreSession(ctx, collection, safeName, safeMime, relFolder);
        }

        // Android 7-9 (API 24-28): require WRITE_EXTERNAL_STORAGE before touching public Documents
        if (!hasWriteStoragePermission(ctx)) {
            throw new SecurityException("WRITE_EXTERNAL_STORAGE permission not granted");
        }
        return openLegacyDocumentsSession(safeName, safeSubfolder);
    }

    private SaveSession openMediaStoreSession(
        Context ctx,
        Uri collection,
        String safeName,
        String safeMime,
        String relFolder
    ) throws Exception {
        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, safeName);
        values.put(MediaStore.MediaColumns.MIME_TYPE, safeMime);
        values.put(MediaStore.MediaColumns.RELATIVE_PATH, relFolder);
        values.put(MediaStore.MediaColumns.IS_PENDING, 1);

        ContentResolver cr = ctx.getContentResolver();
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

    @SuppressWarnings("deprecation")
    private SaveSession openLegacyDocumentsSession(String safeName, String safeSubfolder) throws Exception {
        String relFolder = Environment.DIRECTORY_DOCUMENTS + "/" + safeSubfolder;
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
        session.out.close();
        String uriStr = "";
        String finalName = session.displayName;
        if (session.mediaUri != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContentResolver cr = ctx.getContentResolver();
            ContentValues done = new ContentValues();
            done.put(MediaStore.MediaColumns.IS_PENDING, 0);
            cr.update(session.mediaUri, done, null, null);
            session.finalized = true;
            finalName = queryDisplayName(cr, session.mediaUri, session.displayName);
            uriStr = session.mediaUri.toString();
        } else if (session.legacyFile != null) {
            session.finalized = true;
            uriStr = Uri.fromFile(session.legacyFile).toString();
            if (ctx != null) {
                try {
                    MediaScannerConnection.scanFile(
                        ctx,
                        new String[]{session.legacyFile.getAbsolutePath()},
                        null,
                        null
                    );
                } catch (Exception ignored) {
                    // ignore media scan error
                }
            }
        } else {
            session.finalized = true;
        }

        JSObject res = new JSObject();
        res.put("savedName", finalName);
        res.put("uri", uriStr);
        res.put("relativeFolder", session.relativeFolder);
        return res;
    }

    private void abortSessionInternal(Context ctx, SaveSession session) {
        if (session.finalized || !session.aborted.compareAndSet(false, true)) {
            return;
        }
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

    private static String detectMediaKind(String safeName, String safeMime) {
        String mime = safeMime == null ? "" : safeMime.toLowerCase(Locale.ROOT);
        if (mime.startsWith("image/")) return "image";
        if (mime.startsWith("video/")) return "video";
        if (mime.startsWith("audio/")) return "audio";
        if (safeName != null) {
            String lower = safeName.toLowerCase(Locale.ROOT);
            int dot = lower.lastIndexOf('.');
            if (dot >= 0 && dot < lower.length() - 1) {
                String ext = lower.substring(dot + 1);
                switch (ext) {
                    case "jpg":
                    case "jpeg":
                    case "png":
                    case "webp":
                    case "gif":
                    case "bmp":
                    case "heic":
                    case "heif":
                    case "avif":
                    case "dng":
                    case "wbmp":
                        return "image";
                    case "mp4":
                    case "m4v":
                    case "webm":
                    case "mov":
                    case "mkv":
                    case "avi":
                    case "3gp":
                    case "ts":
                        return "video";
                    case "mp3":
                    case "wav":
                    case "m4a":
                    case "aac":
                    case "ogg":
                    case "opus":
                    case "flac":
                    case "amr":
                        return "audio";
                    default:
                        break;
                }
            }
        }
        return "other";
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
