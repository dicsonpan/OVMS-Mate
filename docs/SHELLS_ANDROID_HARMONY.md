# Android / 纯血鸿蒙薄壳实施说明

> 按"不改后端、套壳式适配"实现 WebView 两端。跨平台（含微信小程序）总览见 `README.md`。
> 两端 WebView 文档源均为 `https://ovmsmate.com`，因此 `__Host-ovmsmate_session`、
> 相对 `/api/*`、`X-Requested-With: ovmsmate` CSRF 头、`wss://` WebSocket 全部原样生效。

## 1. 在线平台调研结论（为什么仍需薄壳工程）

| 平台 / 路线 | 能否直接免代码出包 | 结论 |
|---|---|---|
| **PWABuilder**（微软，云端 Bubblewrap TWA 生成签名 APK/AAB） | 安卓可以，免费 | ❌ 不采用：TWA 依赖 Android Chrome / GMS，国内 Android 无 GMS 时退化为外部浏览器；需在站点发布 `.well-known/assetlinks.json` 绑定签名指纹；且要求站点先具备完整 PWA（manifest + Service Worker）。与"国内 Android 稳定同源"目标冲突 |
| **国内云打包**（DCloud 云打包 / APICloud / yundabao 等） | 安卓可以 | ❌ 不采用：默认把网页资源本地化打进 APK（`file://` / `http://localhost`），会破坏 `__Host-` cookie 与同源 API；且附带平台 SDK/广告，不产出纯血鸿蒙 HAP |
| **uni-app x**（DCloud，支持纯血鸿蒙 HAP） | 不可以 | ❌ 官方文档明确"鸿蒙没有做云打包"，仍需本地 DevEco Studio + 华为签名证书；且需重写为 Vue/uvue 工程，与现有 React SPA 断裂 |
| **AnyPWA**（AppGallery 上的 ArkWeb 网页应用容器） | 不是独立 HAP | ❌ 面向 HarmonyOS PC/2-in-1，网页运行在 AnyPWA Bundle 内，不能生成 OVMS Mate 独立应用，且当前 ArkWeb 不支持 Service Worker |
| **华为云鸿蒙开发实践中心**（云端 DevSpace） | 需要工程代码 | ✅ 可用作**免本地安装 DevEco 的鸿蒙编译环境**；产出 unsigned HAP，真机安装仍需签名 |
| **GitHub Actions**（云端 JDK + Android SDK） | 需要工程代码 | ✅ 可用作**免本地安装 Android Studio 的安卓出包环境**；本仓库已配置 |

一句话结论：**纯血鸿蒙不存在"输入网址一键出 HAP"的公共服务**；安卓虽有 PWABuilder 一键 TWA，但因其 GMS 依赖与 PWA/assetlinks 前提，不满足本项目的同源与国内设备约束。因此采用两份极小薄壳工程 + 云端构建来免除本地原生工具链安装。

## 2. 工程结构

```
capacitor.config.ts                      # Android 主加载源锁定 https://ovmsmate.com
android/                                 # Capacitor 8.7.2 原生工程（targetSdk 36）
  app/src/main/java/com/ovmsmate/app/
    MainActivity.java                    # WebView 返回键历史回退 + 离线提示条
  app/src/main/AndroidManifest.xml       # usesCleartextTraffic=false, INTERNET
harmony/                                 # HarmonyOS Stage / ArkTS 原生工程（bundleName: com.ovmsmate.app）
  hvigor/hvigor-config.json5             # hvigor 源配置（注意：勿把 harmony/hvigor/ 加进 .gitignore）
  oh-package.json5                       # modelVersion 6.1.1
  build-profile.json5                    # compatible/targetSdkVersion 6.1.0(23)
  entry/src/main/ets/pages/Index.ets     # ArkWeb 加载 https://ovmsmate.com
  entry/src/main/ets/entryability/EntryAbility.ets  # 窗口背景与状态栏/导航栏配色
  entry/src/main/module.json5            # ohos.permission.INTERNET, GET_NETWORK_INFO
.github/workflows/build-android.yml      # 云端构建 debug APK
scripts/check-shell-origins.mjs          # 同源/安全静态门禁（npm run guard:shells）
```

## 3. 出包方式（均无需在本机安装 Android Studio / DevEco Studio）

### Android APK
推送到 GitHub 后，在 Actions 手动触发 **Build Android shell (cloud, no local Android SDK needed)**，
下载 artifact `ovms-mate-android-debug` 中的 `app-debug.apk`。
如需本地出包：`npm run cap:build:android`（需 JDK 21 + Android SDK 36）。

### 纯血鸿蒙 HAP（华为云 DevSpace 云端实践，可直接粘贴）

1. 打开华为云「鸿蒙开发实践中心」→ 作业中心 → 项目管理 → 新建项目，选择「体验版」环境（免费、3 小时，免 AK/SK 授权）。表单填写：
   - 名称：`OVMS Mate`
   - 本地工作目录：`ovms-mate-harmony`（仅英文/数字/`-_. /`，不含中文、空格、`.`）
   - 技术模板：**空项目**
   - Git 仓库地址：**留空**（该字段仅支持 SSH 格式，需先配 Git 公钥，用于代码回写）
   - 案例公仓地址：`https://github.com/dicsonpan/OVMS-Mate.git`（HTTPS 公仓，创建时自动首次拉取；HarmonyOS 工程位于仓库的 `harmony/` 子目录）
   - 描述：`OVMS Mate HarmonyOS NEXT ArkWeb shell`
2. 进入云端环境后执行（仓库已按云端工具链 26.0.0 / DevEco 6.x 预置版本，直接编译即可）：

```bash
cd harmony

# 环境变量（DevSpace 通常已预置；若未预置则按实际路径设置）
export PATH="$HOME/command-line-tools/bin:$PATH"
export DEVECO_SDK_HOME="$HOME/command-line-tools/sdk"

ohpm install --all
hvigorw assembleHap --mode module -p module=entry -p product=default --no-daemon
```

3. 产物：`entry/build/default/outputs/default/entry-default-unsigned.hap`。
   **未签名 HAP 无法安装到真机**；真机调试/上架需华为开发者账号的调试或发布证书与 Profile，
   用 DevEco Studio（或 `hap-sign-tool.jar`）签名后出包。`harmony/build-profile.json5` 的
   `signingConfigs` 刻意留空，不要把证书或密码提交进仓库。

> 版本取舍：仓库当前提交的是 `compatibleSdkVersion: "6.1.0(23)"`、`targetSdkVersion: "6.1.0(23)"`
> 与 `modelVersion: "6.1.1"`，直接面向华为云 DevSpace 26.0.0 工具链。若要用本地 DevEco 面向
> NEXT API 12 真机出包，把 `compatibleSdkVersion` 改为 `"12"` 即可。

### Android 云端构建（已实测通过）
- GitHub Actions 推送 workflow 文件需要 PAT 含 `workflow` scope；workflow 必须位于默认分支 `main` 才能运行。
- `.github/workflows/build-android.yml` 使用 runner 预装的 Android SDK（`/usr/local/lib/android/sdk`）
  手动安装 `platforms;android-36`，避免 `android-actions/setup-android@v3` 调用已下线的 `sdkmanager tools`。
- 产物 artifact：`ovms-mate-android-debug` → `app-debug.apk`（约 4.5 MB，debug 签名）。
  有人把它下载到了本机 `dist/ovms-mate-android-debug.apk`，**`dist/` 已被 gitignore，二进制不进仓库**，
  统一以 GitHub Actions artifact 为准。
- CI 实测捕获并修复了 `MainActivity.onDestroy()` 可见性问题（Capacitor 8 的 `BridgeActivity.onDestroy()` 为 `public`）。
- 已核对 APK 内 `assets/capacitor.config.json` 的 `server.url` 为 `https://ovmsmate.com`。

## 4. 同源门禁（每端必测）

- 登录写入 `__Host-ovmsmate_session`；`/api/session` 返回已登录；
- `openStream()` 的 `wss://ovmsmate.com` 能连上并收到帧；
- 一次写操作（如保存费率/地点）不报 `missing CSRF header`；
- 请求均为 `https://ovmsmate.com` 同源，无 CORS 报错；
- 静态门禁：`npm run guard:shells` 全绿。

## 5. 发布阻塞

- 国内 Android 商店 / AppGallery 上架需 APP 备案（"境外应用"豁免需境外主体 + 服务器仅境外）；
- 腾讯地图 key 需自行申请，前端明文 key 有泄露风险（Free 档不做后端代理）；
- 两端均为在线套壳，断网不可用，不做离线业务数据承诺。
