import type { CapacitorConfig } from '@capacitor/cli';

/**
 * OVMS Mate Android shell (Capacitor 8).
 *
 * Deliberate architecture decision (see docs/FULL_PLATFORM_APP_PLAN.md v2):
 * The WebView's document origin is the production site https://ovmsmate.com,
 * NOT a local capacitor:// origin. This keeps the existing same-origin
 * __Host-ovmsmate_session cookie, relative /api/* calls, CSRF header and
 * WebSocket upgrade working with ZERO backend changes.
 *
 * Capacitor marks server.url / allowNavigation as "not intended for production".
 * This is an accepted trade-off here: the shell is a thin online container and
 * has no offline business data. Do not override via CAP_SERVER_URL in release.
 */
const config: CapacitorConfig = {
  appId: 'com.ovmsmate.app',
  appName: 'OVMS Mate',
  webDir: 'dist',
  server: {
    url: 'https://ovmsmate.com',
    allowNavigation: ['ovmsmate.com', 'www.ovmsmate.com', 'api.ovmsmate.com'],
  },
  android: {
    allowMixedContent: false,
    backgroundColor: '#0f172a',
  },
  plugins: {
    SplashScreen: {
      launchAutoHide: true,
      backgroundColor: '#0f172a',
      showSpinner: false,
    },
    StatusBar: {
      style: 'DARK',
      backgroundColor: '#0f172a',
      overlaysWebView: false,
    },
  },
};

export default config;
