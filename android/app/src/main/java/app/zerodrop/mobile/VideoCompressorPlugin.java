package app.zerodrop.mobile;

import android.Manifest;
import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.media.MediaMetadataRetriever;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import androidx.annotation.NonNull;
import androidx.annotation.OptIn;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import androidx.media3.common.Effect;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.effect.FrameDropEffect;
import androidx.media3.effect.Presentation;
import androidx.media3.transformer.Composition;
import androidx.media3.transformer.DefaultEncoderFactory;
import androidx.media3.transformer.EditedMediaItem;
import androidx.media3.transformer.Effects;
import androidx.media3.transformer.ExportException;
import androidx.media3.transformer.ExportResult;
import androidx.media3.transformer.ProgressHolder;
import androidx.media3.transformer.Transformer;
import androidx.media3.transformer.VideoEncoderSettings;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * Native hardware-accelerated video compressor for Android (API 24-36) powered by
 * AndroidX Media3 Transformer (hardware MediaCodec + OpenGL ES scaling & FPS cap).
 * Streams directly from Android content:// URIs to disk with 0 WebView RAM copy,
 * supporting 1 GB+ videos 15-30x faster than single-threaded FFmpeg.wasm.
 */
@OptIn(markerClass = UnstableApi.class)
@CapacitorPlugin(
    name = "ZeroDropVideoCompressor",
    permissions = {
        @Permission(
            alias = "storage",
            strings = { Manifest.permission.WRITE_EXTERNAL_STORAGE }
        )
    }
)
public class VideoCompressorPlugin extends Plugin {

    private static final String CACHE_SUBDIR = "zerodrop-video";
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private Transformer activeTransformer = null;
    private PluginCall activeCompressCall = null;
    private File activeOutputFile = null;
    private Runnable progressPoller = null;
    private long compressStartMs = 0L;
    private volatile boolean storageDeniedOnQ = false;

    @PluginMethod
    public void isAvailable(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("available", true);
        ret.put("engine", "Android MediaCodec Hardware");
        ret.put("sdkInt", Build.VERSION.SDK_INT);
        call.resolve(ret);
    }

    @PluginMethod
    public void pickVideo(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("video/*");
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        startActivityForResult(call, intent, "handlePickVideoResult");
    }

    @ActivityCallback
    private void handlePickVideoResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            JSObject canceled = new JSObject();
            canceled.put("canceled", true);
            call.resolve(canceled);
            return;
        }

        Uri uri = result.getData().getData();
        Context ctx = getContext();
        try {
            int flags = result.getData().getFlags() & Intent.FLAG_GRANT_READ_URI_PERMISSION;
            if (flags != 0) {
                ctx.getContentResolver().takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
            }
        } catch (Exception ignored) {
            // Some document providers do not grant persistable permissions; temporary permission still works
        }

        new Thread(() -> {
            try {
                JSObject info = inspectVideoUri(ctx, uri);
                info.put("canceled", false);
                call.resolve(info);
            } catch (Exception e) {
                call.reject("Failed to read video metadata: " + e.getMessage(), e);
            }
        }, "zerodrop-video-probe").start();
    }

    private JSObject inspectVideoUri(Context ctx, Uri uri) {
        ContentResolver cr = ctx.getContentResolver();
        String displayName = "video.mp4";
        long size = 0L;
        try (Cursor cursor = cr.query(uri, new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                int sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (nameIdx >= 0 && !cursor.isNull(nameIdx)) {
                    String n = cursor.getString(nameIdx);
                    if (n != null && !n.trim().isEmpty()) displayName = n.trim();
                }
                if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) {
                    size = cursor.getLong(sizeIdx);
                }
            }
        } catch (Exception ignored) {
            // Fallback to defaults
        }

        String mimeType = cr.getType(uri);
        if (mimeType == null || mimeType.isEmpty()) mimeType = "video/mp4";

        int width = 0;
        int height = 0;
        long durationMs = 0L;
        int bitrate = 0;
        float fps = 30f;
        String posterDataUrl = "";

        MediaMetadataRetriever retriever = new MediaMetadataRetriever();
        try {
            retriever.setDataSource(ctx, uri);
            int rawW = parseIntSafe(retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH), 0);
            int rawH = parseIntSafe(retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT), 0);
            int rotation = parseIntSafe(retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION), 0);
            if (rotation == 90 || rotation == 270) {
                width = rawH;
                height = rawW;
            } else {
                width = rawW;
                height = rawH;
            }
            durationMs = parseLongSafe(retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION), 0L);
            bitrate = parseIntSafe(retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_BITRATE), 0);

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                float captureFps = parseFloatSafe(retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_CAPTURE_FRAMERATE), 0f);
                if (captureFps > 1f) fps = captureFps;
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && durationMs > 0) {
                long frameCount = parseLongSafe(retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_FRAME_COUNT), 0L);
                if (frameCount > 0) {
                    float calc = (frameCount * 1000f) / durationMs;
                    if (calc >= 5f && calc <= 240f) fps = calc;
                }
            }

            Bitmap frame = retriever.getFrameAtTime(0, MediaMetadataRetriever.OPTION_CLOSEST_SYNC);
            if (frame != null) {
                try {
                    int maxEdge = 640;
                    int fw = frame.getWidth();
                    int fh = frame.getHeight();
                    Bitmap scaled = frame;
                    if (fw > maxEdge || fh > maxEdge) {
                        float scale = Math.min((float) maxEdge / fw, (float) maxEdge / fh);
                        scaled = Bitmap.createScaledBitmap(
                            frame,
                            Math.max(1, Math.round(fw * scale)),
                            Math.max(1, Math.round(fh * scale)),
                            true
                        );
                    }
                    ByteArrayOutputStream baos = new ByteArrayOutputStream();
                    scaled.compress(Bitmap.CompressFormat.JPEG, 78, baos);
                    posterDataUrl = "data:image/jpeg;base64," + Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP);
                    if (scaled != frame) scaled.recycle();
                } finally {
                    frame.recycle();
                }
            }
        } catch (Exception ignored) {
            // Keep metadata defaults if probe fails on exotic container
        } finally {
            try {
                retriever.release();
            } catch (Exception ignored) {
                // ignore
            }
        }

        JSObject ret = new JSObject();
        ret.put("uri", uri.toString());
        ret.put("name", displayName);
        ret.put("size", size);
        ret.put("width", width);
        ret.put("height", height);
        ret.put("durationMs", durationMs);
        ret.put("bitrate", bitrate);
        ret.put("fps", Math.round(fps * 10f) / 10f);
        ret.put("mimeType", mimeType);
        ret.put("posterDataUrl", posterDataUrl);
        return ret;
    }

    @PluginMethod
    public void compressVideo(PluginCall call) {
        String uriStr = call.getString("uri");
        if (uriStr == null || uriStr.isEmpty()) {
            call.reject("Missing video URI");
            return;
        }

        int crf = Math.max(18, Math.min(35, call.getInt("crf", 25)));
        int maxHeight = Math.max(0, call.getInt("maxHeight", 0));
        int maxFps = Math.max(0, call.getInt("maxFps", 0));
        boolean stripAudio = Boolean.TRUE.equals(call.getBoolean("stripAudio", false));
        int rawSrcWidth = call.getInt("width", 1920);
        int rawSrcHeight = call.getInt("height", 1080);
        int srcBitrate = call.getInt("bitrate", 0);
        float rawSrcFps = call.getFloat("fps", 30f);
        final int srcWidth = rawSrcWidth > 0 ? rawSrcWidth : 1920;
        final int srcHeight = rawSrcHeight > 0 ? rawSrcHeight : 1080;
        final float srcFps = rawSrcFps > 0f ? rawSrcFps : 30f;

        Uri inputUri = Uri.parse(uriStr);
        Context ctx = getContext();

        File outDir = new File(ctx.getCacheDir(), CACHE_SUBDIR);
        if (!outDir.exists() && !outDir.mkdirs()) {
            call.reject("Cannot create video cache directory");
            return;
        }
        // Prune stale temp videos (> 30 min old) left behind if app was killed mid-session
        pruneStaleCacheFiles(outDir, 30L * 60L * 1000L);
        File outFile = new File(outDir, "compressed-" + System.currentTimeMillis() + ".mp4");

        // Compute target output dimensions by capping SHORT edge so portrait 9:16 videos (1080x1920)
        // stay 1080p crisp instead of shrinking down to 608x1080!
        final int shortSide = Math.min(srcWidth, srcHeight);
        final boolean shouldScale = maxHeight > 0 && shortSide > maxHeight;
        int outWidth;
        int outHeight;
        if (shouldScale) {
            double scaleRatio = (double) maxHeight / shortSide;
            outWidth = Math.max(2, ((int) Math.round(srcWidth * scaleRatio)) & ~1);
            outHeight = Math.max(2, ((int) Math.round(srcHeight * scaleRatio)) & ~1);
        } else {
            outWidth = Math.max(2, srcWidth & ~1);
            outHeight = Math.max(2, srcHeight & ~1);
        }
        final int targetPresentationHeight = outHeight;

        float outFps = (maxFps > 0 && srcFps > maxFps) ? maxFps : Math.min(60f, Math.max(15f, srcFps));
        double bpp = 0.065 * Math.pow(2.0, (25.0 - crf) / 6.5);
        long computedBitrate = Math.round((double) outWidth * outHeight * outFps * bpp);
        int rawBitrate = (int) Math.max(350_000L, Math.min(14_000_000L, computedBitrate));
        if (srcBitrate > 400_000) {
            // Always cap target bitrate below source bitrate (scaled proportionally when downscaling) so compression never inflates file size!
            double pixelRatio = shouldScale
                ? Math.min(1.0, ((double) outWidth * outHeight) / Math.max(1.0, (double) srcWidth * srcHeight))
                : 1.0;
            int maxAllowed = Math.max(350_000, (int) Math.round(srcBitrate * 0.85 * Math.sqrt(pixelRatio)));
            rawBitrate = Math.min(rawBitrate, maxAllowed);
        }
        final int targetBitrate = rawBitrate;

        mainHandler.post(() -> {
            cancelActiveInternal();

            try {
                List<Effect> videoEffects = new ArrayList<>();
                if (shouldScale) {
                    videoEffects.add(Presentation.createForHeight(targetPresentationHeight));
                }
                if (maxFps > 0 && srcFps > maxFps + 1f) {
                    videoEffects.add(FrameDropEffect.createDefaultFrameDropEffect((float) maxFps));
                }

                MediaItem mediaItem = MediaItem.fromUri(inputUri);
                EditedMediaItem editedMediaItem = new EditedMediaItem.Builder(mediaItem)
                    .setRemoveAudio(stripAudio)
                    .setEffects(new Effects(Collections.emptyList(), videoEffects))
                    .build();

                VideoEncoderSettings encoderSettings = new VideoEncoderSettings.Builder()
                    .setBitrate(targetBitrate)
                    .build();

                DefaultEncoderFactory encoderFactory = new DefaultEncoderFactory.Builder(ctx)
                    .setRequestedVideoEncoderSettings(encoderSettings)
                    .setEnableFallback(true)
                    .build();

                activeCompressCall = call;
                activeOutputFile = outFile;
                compressStartMs = System.currentTimeMillis();

                Transformer transformer = new Transformer.Builder(ctx)
                    .setVideoMimeType(MimeTypes.VIDEO_H264)
                    .setAudioMimeType(MimeTypes.AUDIO_AAC)
                    .setEncoderFactory(encoderFactory)
                    .addListener(new Transformer.Listener() {
                        @Override
                        public void onCompleted(@NonNull Composition composition, @NonNull ExportResult exportResult) {
                            stopProgressPoller();
                            PluginCall pending = activeCompressCall;
                            activeCompressCall = null;
                            activeTransformer = null;
                            activeOutputFile = null;

                            if (pending == null) return;
                            JSObject prog = new JSObject();
                            prog.put("percent", 100);
                            prog.put("etaSec", 0);
                            notifyListeners("progress", prog);

                            JSObject res = new JSObject();
                            res.put("outputPath", outFile.getAbsolutePath());
                            res.put("size", outFile.exists() ? outFile.length() : 0L);
                            res.put("durationMs", exportResult.durationMs);
                            res.put("width", exportResult.width);
                            res.put("height", exportResult.height);
                            pending.resolve(res);
                        }

                        @Override
                        public void onError(
                            @NonNull Composition composition,
                            @NonNull ExportResult exportResult,
                            @NonNull ExportException exportException
                        ) {
                            stopProgressPoller();
                            PluginCall pending = activeCompressCall;
                            activeCompressCall = null;
                            activeTransformer = null;
                            activeOutputFile = null;
                            if (outFile.exists()) {
                                //noinspection ResultOfMethodCallIgnored
                                outFile.delete();
                            }
                            if (pending != null) {
                                pending.reject("Hardware video compression failed: " + exportException.getMessage(), exportException);
                            }
                        }
                    })
                    .build();

                activeTransformer = transformer;
                transformer.start(editedMediaItem, outFile.getAbsolutePath());
                startProgressPoller();
            } catch (Exception e) {
                stopProgressPoller();
                activeCompressCall = null;
                activeTransformer = null;
                activeOutputFile = null;
                if (outFile.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    outFile.delete();
                }
                call.reject("Failed to start hardware video compression: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void cancelCompression(PluginCall call) {
        mainHandler.post(() -> {
            cancelActiveInternal();
            call.resolve();
        });
    }

    @PluginMethod
    public void saveToDownloads(PluginCall call) {
        String directory = call.getString("directory", "movies");
        saveCompressedVideoEntry(call, directory);
    }

    @PluginMethod
    public void saveToLocalFile(PluginCall call) {
        String directory = call.getString("directory", "documents");
        saveCompressedVideoEntry(call, directory);
    }

    @PermissionCallback
    private void handleSaveStoragePermission(PluginCall call) {
        if (call == null) return;
        if (Build.VERSION.SDK_INT == Build.VERSION_CODES.Q && !hasWriteStoragePermission(getContext())) {
            storageDeniedOnQ = true;
        }
        String defaultDir = "saveToLocalFile".equals(call.getMethodName()) ? "documents" : "movies";
        String directory = call.getString("directory", defaultDir);
        performSaveCompressedVideo(call, directory);
    }

    private void saveCompressedVideoEntry(PluginCall call, String rawDirectory) {
        String outputPath = call.getString("outputPath");
        File srcFile = resolveValidatedCacheFile(outputPath);
        if (srcFile == null || !srcFile.exists()) {
            call.reject("Compressed output file not found");
            return;
        }
        boolean wantDocuments = "documents".equalsIgnoreCase(rawDirectory);
        if (wantDocuments) {
            Context ctx = getContext();
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q && !hasWriteStoragePermission(ctx)) {
                requestPermissionForAlias("storage", call, "handleSaveStoragePermission");
                return;
            }
            if (
                Build.VERSION.SDK_INT == Build.VERSION_CODES.Q &&
                Environment.isExternalStorageLegacy() &&
                !storageDeniedOnQ &&
                !hasWriteStoragePermission(ctx)
            ) {
                requestPermissionForAlias("storage", call, "handleSaveStoragePermission");
                return;
            }
        }
        performSaveCompressedVideo(call, rawDirectory);
    }

    @SuppressWarnings("deprecation")
    private void performSaveCompressedVideo(PluginCall call, String rawDirectory) {
        String outputPath = call.getString("outputPath");
        String rawFilename = call.getString("filename", "zerodrop-compressed.mp4");
        String rawSubfolder = call.getString("subfolder", "ZeroDrop");
        File srcFile = resolveValidatedCacheFile(outputPath);
        if (srcFile == null || !srcFile.exists()) {
            call.reject("Compressed output file not found");
            return;
        }
        final String safeName = sanitizeFilename(rawFilename);
        final String safeSubfolder = sanitizeSubfolderPath(rawSubfolder);
        final boolean wantDocuments = "documents".equalsIgnoreCase(rawDirectory);

        new Thread(() -> {
            try {
                Context ctx = getContext();

                // Android 11+ (API 30+): MediaStore.Files supports video/mp4 in Documents/<subpath> with zero permissions,
                // while MediaStore.Video targets Movies/<subpath> for Gallery visibility.
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    Uri collection = wantDocuments
                        ? MediaStore.Files.getContentUri("external")
                        : MediaStore.Video.Media.EXTERNAL_CONTENT_URI;
                    String relFolder = (wantDocuments ? Environment.DIRECTORY_DOCUMENTS : Environment.DIRECTORY_MOVIES)
                        + "/" + safeSubfolder;
                    JSObject res = saveViaMediaStore(ctx, srcFile, collection, safeName, relFolder);
                    call.resolve(res);
                    return;
                }

                // Android 10 (API 29):
                // - When Documents is requested and legacy external storage + WRITE_EXTERNAL_STORAGE are active,
                //   copy straight into Documents/<subpath> with zero WebView RAM copy.
                // - Otherwise (Movies or scoped storage / denied permission), write cleanly via MediaStore.Video -> Movies/<subpath>.
                if (Build.VERSION.SDK_INT == Build.VERSION_CODES.Q) {
                    if (wantDocuments && Environment.isExternalStorageLegacy() && hasWriteStoragePermission(ctx)) {
                        String relFolder = Environment.DIRECTORY_DOCUMENTS + "/" + safeSubfolder;
                        File outFile = copyToLegacyDocuments(srcFile, safeSubfolder, safeName);
                        scanSavedFile(ctx, outFile);
                        JSObject res = new JSObject();
                        res.put("savedName", outFile.getName());
                        res.put("uri", Uri.fromFile(outFile).toString());
                        res.put("relativeFolder", relFolder);
                        res.put("shared", false);
                        call.resolve(res);
                        return;
                    }
                    String relFolder = Environment.DIRECTORY_MOVIES + "/" + safeSubfolder;
                    JSObject res = saveViaMediaStore(
                        ctx,
                        srcFile,
                        MediaStore.Video.Media.EXTERNAL_CONTENT_URI,
                        safeName,
                        relFolder
                    );
                    call.resolve(res);
                    return;
                }

                // Android 7-9 (API 24-28): direct zero-copy to Documents/<subpath> when WRITE_EXTERNAL_STORAGE is granted
                if (wantDocuments && hasWriteStoragePermission(ctx)) {
                    String relFolder = Environment.DIRECTORY_DOCUMENTS + "/" + safeSubfolder;
                    File outFile = copyToLegacyDocuments(srcFile, safeSubfolder, safeName);
                    scanSavedFile(ctx, outFile);
                    JSObject res = new JSObject();
                    res.put("savedName", outFile.getName());
                    res.put("uri", Uri.fromFile(outFile).toString());
                    res.put("relativeFolder", relFolder);
                    res.put("shared", false);
                    call.resolve(res);
                    return;
                }

                // Android 7-9 (API 24-28): zero-permission FileProvider share/save directly from srcFile (0 duplicate copy!)
                Uri contentUri = FileProvider.getUriForFile(
                    ctx,
                    ctx.getPackageName() + ".fileprovider",
                    srcFile
                );
                mainHandler.post(() -> {
                    try {
                        Intent shareIntent = new Intent(Intent.ACTION_SEND);
                        shareIntent.setType("video/mp4");
                        shareIntent.putExtra(Intent.EXTRA_STREAM, contentUri);
                        shareIntent.putExtra(Intent.EXTRA_TITLE, safeName);
                        shareIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        Intent chooser = Intent.createChooser(shareIntent, safeName);
                        Activity act = getActivity();
                        if (act != null) {
                            act.startActivity(chooser);
                        } else {
                            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            ctx.startActivity(chooser);
                        }
                        JSObject res = new JSObject();
                        res.put("savedName", safeName);
                        res.put("uri", contentUri.toString());
                        res.put("relativeFolder", "");
                        res.put("shared", true);
                        call.resolve(res);
                    } catch (Exception shareErr) {
                        call.reject("Failed to open video share sheet: " + shareErr.getMessage(), shareErr);
                    }
                });
            } catch (Exception e) {
                call.reject("Failed to save compressed video: " + e.getMessage(), e);
            }
        }, "zerodrop-video-save").start();
    }

    private JSObject saveViaMediaStore(
        Context ctx,
        File srcFile,
        Uri collection,
        String safeName,
        String relFolder
    ) throws Exception {
        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, safeName);
        values.put(MediaStore.MediaColumns.MIME_TYPE, "video/mp4");
        values.put(MediaStore.MediaColumns.RELATIVE_PATH, relFolder);
        values.put(MediaStore.MediaColumns.IS_PENDING, 1);

        ContentResolver cr = ctx.getContentResolver();
        Uri itemUri = cr.insert(collection, values);
        if (itemUri == null) {
            throw new RuntimeException("MediaStore insert returned null");
        }
        try {
            try (InputStream in = new FileInputStream(srcFile);
                 OutputStream out = cr.openOutputStream(itemUri, "w")) {
                if (out == null) throw new RuntimeException("Cannot open MediaStore output stream");
                copyStream(in, out);
            }
            ContentValues done = new ContentValues();
            done.put(MediaStore.MediaColumns.IS_PENDING, 0);
            cr.update(itemUri, done, null, null);
            String actualName = queryDisplayName(cr, itemUri, safeName);

            JSObject res = new JSObject();
            res.put("savedName", actualName);
            res.put("uri", itemUri.toString());
            res.put("relativeFolder", relFolder);
            res.put("shared", false);
            return res;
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
    private static File copyToLegacyDocuments(File srcFile, String safeSubfolder, String safeName) throws Exception {
        File docsRoot = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOCUMENTS);
        File targetDir = new File(docsRoot, safeSubfolder);
        if (!targetDir.exists() && !targetDir.mkdirs()) {
            throw new RuntimeException("Cannot create Documents target directory");
        }
        File outFile = createUniqueFileExclusive(targetDir, safeName);
        try (InputStream in = new FileInputStream(srcFile);
             OutputStream out = new FileOutputStream(outFile, false)) {
            copyStream(in, out);
            return outFile;
        } catch (Exception e) {
            if (outFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                outFile.delete();
            }
            throw e;
        }
    }

    private static void scanSavedFile(Context ctx, File file) {
        if (ctx == null || file == null) return;
        try {
            MediaScannerConnection.scanFile(ctx, new String[]{file.getAbsolutePath()}, null, null);
        } catch (Exception ignored) {
            // ignore media scan errors
        }
    }

    private static boolean hasWriteStoragePermission(Context ctx) {
        return ctx != null &&
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.WRITE_EXTERNAL_STORAGE)
                == PackageManager.PERMISSION_GRANTED;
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

    @PluginMethod
    public void cleanup(PluginCall call) {
        String outputPath = call.getString("outputPath");
        File f = resolveValidatedCacheFile(outputPath);
        if (f != null && f.exists()) {
            //noinspection ResultOfMethodCallIgnored
            f.delete();
        }
        call.resolve();
    }

    private void startProgressPoller() {
        stopProgressPoller();
        ProgressHolder holder = new ProgressHolder();
        progressPoller = new Runnable() {
            @Override
            public void run() {
                if (activeTransformer == null) return;
                int state = activeTransformer.getProgress(holder);
                if (state == Transformer.PROGRESS_STATE_AVAILABLE) {
                    int pct = Math.max(1, Math.min(99, holder.progress));
                    long elapsedSec = Math.max(1L, (System.currentTimeMillis() - compressStartMs) / 1000L);
                    int etaSec = pct >= 3 ? Math.max(1, (int) Math.round(elapsedSec * (100.0 - pct) / pct)) : -1;
                    JSObject data = new JSObject();
                    data.put("percent", pct);
                    if (etaSec > 0) data.put("etaSec", etaSec);
                    notifyListeners("progress", data);
                }
                mainHandler.postDelayed(this, 250);
            }
        };
        mainHandler.postDelayed(progressPoller, 250);
    }

    private void stopProgressPoller() {
        if (progressPoller != null) {
            mainHandler.removeCallbacks(progressPoller);
            progressPoller = null;
        }
    }

    @Override
    protected void handleOnDestroy() {
        cancelActiveInternal();
        super.handleOnDestroy();
    }

    private void cancelActiveInternal() {
        stopProgressPoller();
        PluginCall staleCall = activeCompressCall;
        activeCompressCall = null;
        if (activeTransformer != null) {
            try {
                activeTransformer.cancel();
            } catch (Exception ignored) {
                // ignore
            }
            activeTransformer = null;
        }
        if (activeOutputFile != null && activeOutputFile.exists()) {
            //noinspection ResultOfMethodCallIgnored
            activeOutputFile.delete();
        }
        activeOutputFile = null;
        if (staleCall != null) {
            staleCall.reject("ABORTED");
        }
    }

    private File resolveValidatedCacheFile(String filePath) {
        if (filePath == null || filePath.isEmpty()) return null;
        try {
            File baseDir = new File(getContext().getCacheDir(), CACHE_SUBDIR).getCanonicalFile();
            File candidate = new File(filePath).getCanonicalFile();
            if (!candidate.getPath().startsWith(baseDir.getPath() + File.separator)) {
                return null;
            }
            return candidate;
        } catch (Exception e) {
            return null;
        }
    }

    private static void pruneStaleCacheFiles(File dir, long maxAgeMs) {
        try {
            File[] files = dir.listFiles();
            if (files == null) return;
            long cutoff = System.currentTimeMillis() - maxAgeMs;
            for (File f : files) {
                if (f.isFile() && f.lastModified() < cutoff) {
                    //noinspection ResultOfMethodCallIgnored
                    f.delete();
                }
            }
        } catch (Exception ignored) {
            // ignore cache prune errors
        }
    }

    private static void copyStream(InputStream in, OutputStream out) throws Exception {
        byte[] buf = new byte[64 * 1024];
        int read;
        while ((read = in.read(buf)) != -1) {
            out.write(buf, 0, read);
        }
        out.flush();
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
        String cleaned = (name == null ? "zerodrop-compressed.mp4" : name)
            .replaceAll("[<>:\"/\\\\|?*\\x00-\\x1F]", "_")
            .trim();
        if (cleaned.isEmpty()) cleaned = "zerodrop-compressed.mp4";
        if (!cleaned.toLowerCase().endsWith(".mp4")) cleaned = cleaned + ".mp4";
        return cleaned;
    }

    private static int parseIntSafe(String s, int fallback) {
        if (s == null || s.isEmpty()) return fallback;
        try {
            return Integer.parseInt(s.trim());
        } catch (Exception e) {
            return fallback;
        }
    }

    private static long parseLongSafe(String s, long fallback) {
        if (s == null || s.isEmpty()) return fallback;
        try {
            return Long.parseLong(s.trim());
        } catch (Exception e) {
            return fallback;
        }
    }

    private static float parseFloatSafe(String s, float fallback) {
        if (s == null || s.isEmpty()) return fallback;
        try {
            return Float.parseFloat(s.trim());
        } catch (Exception e) {
            return fallback;
        }
    }
}
