package app.zerodrop.mobile;

import android.content.res.Configuration;
import android.graphics.Color;
import android.os.Bundle;
import android.view.View;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import android.widget.Toast;
import androidx.activity.OnBackPressedCallback;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private static final int LIGHT_BG = 0xFFFAFAFB;
    private static final int DARK_BG = 0xFF0B0C0F;

    private volatile boolean jsHasBackTarget = false;
    private long lastHomeBackPressMs = 0L;

    @SuppressWarnings("deprecation")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(VideoCompressorPlugin.class);
        super.onCreate(savedInstanceState);

        // Unified edge-to-edge across Android 7-16 with explicit native safe-area padding
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        getWindow().setStatusBarColor(Color.TRANSPARENT);
        getWindow().setNavigationBarColor(Color.TRANSPARENT);

        View content = findViewById(android.R.id.content);
        if (content != null) {
            boolean nightMode = (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
                == Configuration.UI_MODE_NIGHT_YES;
            applySystemBarAppearance(nightMode);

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

        // Expose lightweight native bridge for theme sync and synchronous back-stack state
        if (getBridge() != null && getBridge().getWebView() != null) {
            WebView webView = getBridge().getWebView();
            webView.addJavascriptInterface(new Object() {
                @JavascriptInterface
                public void setSystemBarTheme(boolean isDark) {
                    runOnUiThread(() -> applySystemBarAppearance(isDark));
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

    private void applySystemBarAppearance(boolean isDark) {
        View content = findViewById(android.R.id.content);
        if (content != null) {
            content.setBackgroundColor(isDark ? DARK_BG : LIGHT_BG);
        }
        WindowInsetsControllerCompat controller =
            WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (controller != null) {
            controller.setAppearanceLightStatusBars(!isDark);
            controller.setAppearanceLightNavigationBars(!isDark);
        }
    }
}
