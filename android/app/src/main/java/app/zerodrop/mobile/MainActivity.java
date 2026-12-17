package app.zerodrop.mobile;

import android.animation.Animator;
import android.animation.AnimatorListenerAdapter;
import android.animation.ObjectAnimator;
import android.content.SharedPreferences;
import android.content.res.Configuration;
import android.graphics.Color;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import android.widget.Toast;
import androidx.activity.OnBackPressedCallback;
import androidx.core.graphics.Insets;
import androidx.core.splashscreen.SplashScreen;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private static final int LIGHT_BG = 0xFFFAFAFB;
    private static final int DARK_BG = 0xFF0B0C0F;
    private static final String PREFS_NAME = "zerodrop_prefs";
    private static final String PREF_THEME = "theme";
    private static final long SPLASH_TIMEOUT_MS = 2500L;
    private static final long SPLASH_FADE_MS = 160L;

    private volatile boolean jsHasBackTarget = false;
    private volatile boolean keepSplashOnScreen = true;
    private long lastHomeBackPressMs = 0L;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Runnable splashTimeoutRunnable = () -> keepSplashOnScreen = false;

    @SuppressWarnings("deprecation")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // Install AndroidX SplashScreen before super.onCreate() so the launch splash stays smoothly
        // on screen until WebView + React finish painting the first themed frame (zero flash).
        SplashScreen splashScreen = SplashScreen.installSplashScreen(this);
        splashScreen.setKeepOnScreenCondition(() -> keepSplashOnScreen);
        splashScreen.setOnExitAnimationListener(splashScreenView -> {
            View view = splashScreenView.getView();
            ObjectAnimator fadeOut = ObjectAnimator.ofFloat(view, View.ALPHA, 1f, 0f);
            fadeOut.setDuration(SPLASH_FADE_MS);
            fadeOut.addListener(new AnimatorListenerAdapter() {
                @Override
                public void onAnimationEnd(Animator animation) {
                    try {
                        splashScreenView.remove();
                    } catch (Exception ignored) {
                        // Ignore if activity is already tearing down
                    }
                }
            });
            fadeOut.start();
        });
        mainHandler.postDelayed(splashTimeoutRunnable, SPLASH_TIMEOUT_MS);

        registerPlugin(VideoCompressorPlugin.class);
        super.onCreate(savedInstanceState);

        // Unified edge-to-edge across Android 7-16 with explicit native safe-area padding
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        getWindow().setStatusBarColor(Color.TRANSPARENT);
        getWindow().setNavigationBarColor(Color.TRANSPARENT);

        boolean initialDark = resolveInitialDarkMode();
        applySystemBarAppearance(initialDark);

        View content = findViewById(android.R.id.content);
        if (content != null) {
            ViewCompat.setOnApplyWindowInsetsListener(content, (view, windowInsets) -> {
                Insets bars = windowInsets.getInsets(
                    WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
                );
                Insets ime = windowInsets.getInsets(WindowInsetsCompat.Type.ime());
                boolean imeVisible = windowInsets.isVisible(WindowInsetsCompat.Type.ime());
                int bottomInset = imeVisible ? Math.max(bars.bottom, ime.bottom) : bars.bottom;
                view.setPadding(
                    bars.left,
                    bars.top,
                    bars.right,
                    bottomInset
                );
                // Zero out already-applied insets instead of returning CONSUMED so:
                // 1) WebView >= 139 does not double-shrink its visual viewport for IME, and
                // 2) Inset recalculation still fires reliably when keyboard opens/closes.
                return new WindowInsetsCompat.Builder(windowInsets)
                    .setInsets(
                        WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout(),
                        Insets.NONE
                    )
                    .setInsets(WindowInsetsCompat.Type.ime(), Insets.NONE)
                    .setVisible(WindowInsetsCompat.Type.ime(), false)
                    .build();
            });
            ViewCompat.requestApplyInsets(content);
        }

        // Expose lightweight native bridge for theme sync, splash dismissal, and synchronous back-stack state
        if (getBridge() != null && getBridge().getWebView() != null) {
            WebView webView = getBridge().getWebView();
            webView.addJavascriptInterface(new Object() {
                @JavascriptInterface
                public void setSystemBarTheme(boolean isDark) {
                    saveThemePreference(isDark);
                    runOnUiThread(() -> applySystemBarAppearance(isDark));
                }

                @JavascriptInterface
                public void notifyAppReady() {
                    mainHandler.post(() -> {
                        mainHandler.removeCallbacks(splashTimeoutRunnable);
                        keepSplashOnScreen = false;
                    });
                }

                @JavascriptInterface
                public void setHasBackTarget(boolean hasTarget) {
                    jsHasBackTarget = hasTarget;
                }
            }, "ZeroDropAndroid");
        }

        // Synchronous Android back gesture handler:
        // 1. Inside any modal/camera/document/tool -> pop JS back stack (returns step-by-step to home)
        // 2. On homepage -> double-back within 2s to exit (prevents accidental exit)
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView webView = (getBridge() != null) ? getBridge().getWebView() : null;
                if (jsHasBackTarget && webView != null) {
                    webView.evaluateJavascript(
                        "window.__ZERODROP_HANDLE_BACK__ && window.__ZERODROP_HANDLE_BACK__()",
                        null
                    );
                    return;
                }

                long now = System.currentTimeMillis();
                if (now - lastHomeBackPressMs < 2000L) {
                    finish();
                } else {
                    lastHomeBackPressMs = now;
                    Toast.makeText(MainActivity.this, "再按一次退出 ZeroDrop", Toast.LENGTH_SHORT).show();
                }
            }
        });
    }

    @Override
    public void onDestroy() {
        mainHandler.removeCallbacks(splashTimeoutRunnable);
        super.onDestroy();
    }

    private boolean resolveInitialDarkMode() {
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        String saved = prefs.getString(PREF_THEME, null);
        if ("dark".equals(saved)) return true;
        if ("light".equals(saved)) return false;
        return (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
            == Configuration.UI_MODE_NIGHT_YES;
    }

    private void saveThemePreference(boolean isDark) {
        getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
            .edit()
            .putString(PREF_THEME, isDark ? "dark" : "light")
            .apply();
    }

    private void applySystemBarAppearance(boolean isDark) {
        int bgColor = isDark ? DARK_BG : LIGHT_BG;
        getWindow().getDecorView().setBackgroundColor(bgColor);
        View content = findViewById(android.R.id.content);
        if (content != null) {
            content.setBackgroundColor(bgColor);
        }
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().setBackgroundColor(bgColor);
        }
        WindowInsetsControllerCompat controller =
            WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (controller != null) {
            controller.setAppearanceLightStatusBars(!isDark);
            controller.setAppearanceLightNavigationBars(!isDark);
        }
    }
}
