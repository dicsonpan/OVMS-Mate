import { webview } from '@kit.ArkWeb';
import { connection } from '@kit.NetworkKit';
import { hilog } from '@kit.PerformanceAnalysisKit';

/**
 * OVMS Mate HarmonyOS NEXT (pure Harmony / ArkWeb) shell.
 *
 * The ArkWeb document origin is the production site https://ovmsmate.com.
 * Keeping the document origin identical to the Worker origin preserves the
 * existing __Host-ovmsmate_session cookie, relative /api/* calls, CSRF header
 * and wss:// WebSocket stream with ZERO backend changes.
 */
const APP_ORIGIN: string = 'https://ovmsmate.com';
const DOMAIN: number = 0x0000;
const TAG: string = 'OVMSMateWeb';

@Entry
@Component
struct Index {
  controller: webview.WebviewController = new webview.WebviewController();
  @State progress: number = 0;
  @State isLoading: boolean = true;
  @State loadError: number = 0;
  @State isOffline: boolean = false;

  aboutToAppear(): void {
    this.checkNetwork();
  }

  private checkNetwork(): void {
    try {
      const netHandle: connection.NetHandle = connection.getDefaultNetSync();
      const caps: connection.NetCapabilities = connection.getNetCapabilitiesSync(netHandle);
      const capabilities: Array<connection.NetCap> = caps.networkCap ?? [];
      this.isOffline = !(capabilities && capabilities.includes(connection.NetCap.NET_CAPABILITY_INTERNET));
    } catch (err) {
      this.isOffline = true;
    }
  }

  private retry(): void {
    this.checkNetwork();
    this.loadError = 0;
    this.isLoading = true;
    this.progress = 0;
    try {
      this.controller.refresh();
    } catch (err) {
      hilog.error(DOMAIN, TAG, 'refresh failed: %{public}s', JSON.stringify(err));
    }
  }

  onBackPress(): boolean {
    // Return true to consume the back event for web history; false exits the app.
    try {
      return this.controller.accessBackward();
    } catch (err) {
      hilog.error(DOMAIN, TAG, 'accessBackward failed: %{public}s', JSON.stringify(err));
      return false;
    }
  }

  build() {
    Column() {
      if (this.isOffline) {
        Row() {
          Text($r('app.string.offline_text'))
            .fontSize(13)
            .fontColor('#F8FAFC')
            .textAlign(TextAlign.Center)
            .padding({ left: 16, right: 16, top: 12, bottom: 12 })
        }
        .width('100%')
        .backgroundColor('#B91C1C')
      }

      Stack() {
        Column() {
          Text($r('app.string.load_error_text'))
            .fontSize(15)
            .fontColor('#F1F5F9')
            .margin({ bottom: 20 })
          Button($r('app.string.retry_text'))
            .backgroundColor('#3B82F6')
            .fontColor('#FFFFFF')
            .onClick(() => this.retry())
        }
        .width('100%')
        .height('100%')
        .justifyContent(FlexAlign.Center)
        .visibility(this.loadError !== 0 ? Visibility.Visible : Visibility.None)

        Stack() {
          Web({
            src: APP_ORIGIN,
            controller: this.controller
          })
            .javaScriptAccess(true)
            .domStorageAccess(true)
            .imageAccess(true)
            .onlineImageAccess(true)
            .geolocationAccess(false)
            .mixedMode(MixedMode.None)
            .cacheMode(CacheMode.Default)
            .darkMode(WebDarkMode.Off)
            .backgroundColor('#0F172A')
            .onPageBegin(() => {
              this.isLoading = true;
            })
            .onProgressChange((event) => {
              this.progress = event.newProgress;
            })
            .onPageEnd(() => {
              this.progress = 100;
              this.isLoading = false;
            })
            .onErrorReceive((event) => {
              // Both main frame and sub-resources trigger this callback:
              // only main frame failures should replace the whole page.
              if (event && event.request.isMainFrame()) {
                const code: number = event.error.getErrorCode();
                hilog.error(DOMAIN, TAG, 'ArkWeb main frame error: %{public}d', code);
                if (code !== 0) {
                  this.loadError = code;
                  this.isLoading = false;
                }
              }
            })

          if (this.isLoading) {
            Progress({ value: this.progress, total: 100, type: ProgressType.Linear })
              .width('100%')
              .height(3)
              .color('#3B82F6')
          }
        }
        .width('100%')
        .height('100%')
        .visibility(this.loadError === 0 ? Visibility.Visible : Visibility.Hidden)
      }
      .width('100%')
      .height('100%')
    }
    .width('100%')
    .height('100%')
    .backgroundColor('#0F172A')
  }
}
