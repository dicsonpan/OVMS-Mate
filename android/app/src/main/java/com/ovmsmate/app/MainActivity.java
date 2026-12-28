package com.ovmsmate.app;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebView;
import android.widget.FrameLayout;
import android.widget.TextView;
import androidx.activity.OnBackPressedCallback;
import androidx.annotation.NonNull;
import com.getcapacitor.BridgeActivity;

/**
 * Thin online shell for https://ovmsmate.com.
 *
 * All business logic lives on the remote same-origin Web app; this Activity only
 * adds native shell behavior: WebView history back navigation and a connectivity
 * banner when the device has no network.
 */
public class MainActivity extends BridgeActivity {

    private TextView offlineBanner;
    private ConnectivityManager connectivityManager;
    private ConnectivityManager.NetworkCallback networkCallback;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // Hardware / gesture back: walk WebView history before exiting the app.
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                if (webView != null && webView.canGoBack()) {
                    webView.goBack();
                } else {
                    setEnabled(false);
                    getOnBackPressedDispatcher().onBackPressed();
                    setEnabled(true);
                }
            }
        });

        setupOfflineBanner();
    }

    private void setupOfflineBanner() {
        offlineBanner = new TextView(this);
        offlineBanner.setText("无法连接 ovmsmate.com，请检查网络后重试");
        offlineBanner.setTextColor(0xFFF8FAFC);
        offlineBanner.setBackgroundColor(0xFFB91C1C);
        offlineBanner.setTextSize(13);
        offlineBanner.setPadding(24, 24, 24, 24);
        offlineBanner.setGravity(Gravity.CENTER);
        offlineBanner.setVisibility(View.GONE);

        FrameLayout root = findViewById(android.R.id.content);
        FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.TOP
        );
        root.addView(offlineBanner, params);

        connectivityManager = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
        if (connectivityManager == null) return;

        updateOfflineBanner();
        networkCallback = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(@NonNull Network network) {
                runOnUiThread(() -> {
                    updateOfflineBanner();
                    WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                    if (webView != null) webView.reload();
                });
            }

            @Override
            public void onLost(@NonNull Network network) {
                runOnUiThread(MainActivity.this::updateOfflineBanner);
            }
        };
        connectivityManager.registerNetworkCallback(
                new NetworkRequest.Builder().addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET).build(),
                networkCallback
        );
    }

    private void updateOfflineBanner() {
        boolean online = false;
        if (connectivityManager != null) {
            Network network = connectivityManager.getActiveNetwork();
            NetworkCapabilities caps = connectivityManager.getNetworkCapabilities(network);
            online = caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
        }
        offlineBanner.setVisibility(online ? View.GONE : View.VISIBLE);
    }

    @Override
    protected void onDestroy() {
        if (connectivityManager != null && networkCallback != null) {
            connectivityManager.unregisterNetworkCallback(networkCallback);
        }
        super.onDestroy();
    }
}
