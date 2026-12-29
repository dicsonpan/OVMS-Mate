import { AbilityConstant, UIAbility, Want } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';

const DOMAIN: number = 0x0000;
const TAG: string = 'OVMSMateEntryAbility';

export default class EntryAbility extends UIAbility {
  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    hilog.info(DOMAIN, TAG, 'onCreate');
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    hilog.info(DOMAIN, TAG, 'onWindowStageCreate');
    windowStage.loadContent('pages/Index', (err: BusinessError) => {
      if (err.code) {
        hilog.error(DOMAIN, TAG, 'Failed to load content: %{public}d', err.code);
        return;
      }
      const mainWindow: window.Window = windowStage.getMainWindowSync();
      try {
        // Keep non-immersive layout so ArkUI insets content away from the status
        // bar and gesture bar. navigationBarColor only applies to three-button
        // navigation; the gesture bar area is transparent and reveals the window
        // background, whose default is light (#FFF0F0F0) in light mode. Setting
        // the window background explicitly removes the white strip.
        mainWindow.setWindowLayoutFullScreen(false);
        mainWindow.setWindowBackgroundColor('#0F172A');
        mainWindow.setWindowSystemBarProperties({
          statusBarColor: '#0F172A',
          navigationBarColor: '#0F172A',
          statusBarContentColor: '#F8FAFC',
          navigationBarContentColor: '#F8FAFC'
        });
      } catch (err) {
        hilog.warn(DOMAIN, TAG, 'window system bar setup failed: %{public}s', JSON.stringify(err));
      }
    });
  }

  onForeground(): void {
    hilog.info(DOMAIN, TAG, 'onForeground');
  }

  onBackground(): void {
    hilog.info(DOMAIN, TAG, 'onBackground');
  }

  onDestroy(): void {
    hilog.info(DOMAIN, TAG, 'onDestroy');
  }
}
