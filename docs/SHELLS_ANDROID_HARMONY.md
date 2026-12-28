# Android / 纯血鸿蒙薄壳实施说明（v2 补充）

> 依据 `docs/FULL_PLATFORM_APP_PLAN.md` v2，按"不改后端、套壳式适配"实现先期两端。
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
harmony/                                 # HarmonyOS Stage / ArkTS 原生工程
  entry/src/main/ets/pages/Index.ets     # ArkWeb 加载 https://ovmsmate.com
  entry/src/main/ets/entryability/EntryAbility.ets  # 状态栏/启动页配色
  entry/src/main/module.json5            # ohos.permission.INTERNET, GET_NETWORK_INFO
.github/workflows/build-android.yml      # 云端构建 debug APK
scripts/check-shell-origins.mjs          # 同源/安全静态门禁（npm run guard:shells）
```

## 3. 出包方式（均无需在本机安装 Android Studio / DevEco Studio）

### Android APK
推送到 GitHub 后，在 Actions 手动触发 **Build Android shell (cloud, no local Android SDK needed)**，
下载 artifact `ovms-mate-android-debug` 中的 `app-debug.apk`。
如需本地出包：`npm run cap:build:android`（需 JDK 21 + Android SDK 36）。

### 纯血鸿蒙 HAP
1. 打开华为云「鸿蒙开发实践中心」→ 云端实践 → 选择「体验版」（免费、3 小时，免 AK/SK 授权）。
2. 创建项目时把本仓库 `harmony/` 工程作为代码来源上传/拉取。
3. 云端环境工具链为 26.0.0（DevEco 6.x）：若报 SDK 版本不匹配（00303313），
   把 `harmony/build-profile.json5` 的 `compatibleSdkVersion` 改为 `"6.1.0(23)"`、
   `harmony/oh-package.json5` 的 `modelVersion` 改为 `"6.1.1"`，并执行 `hvigorw assembleHap`。
4. 产物为 `entry-default-unsigned.hap`。**未签名 HAP 无法安装到真机**；
   真机调试/上架需华为开发者账号的调试或发布证书与 Profile，用 DevEco Studio 签名后出包。

> 版本取舍：工程默认 `compatibleSdkVersion: "12"`（覆盖 HarmonyOS NEXT API 12+ 真机，
> 符合主方案 §1.5）。DevEco 6.x / 华为云 DevSpace 用户按上面第 3 步升级版本即可。

## 4. 同源门禁（每端必测）

- 登录写入 `__Host-ovmsmate_session`；`/api/session` 返回已登录；
- `openStream()` 的 `wss://ovmsmate.com` 能连上并收到帧；
- 一次写操作（如保存费率/地点）不报 `missing CSRF header`；
- 请求均为 `https://ovmsmate.com` 同源，无 CORS 报错；
- 静态门禁：`npm run guard:shells` 全绿。

## 5. 发布阻塞（与主方案 §2.4 一致）

- 国内 Android 商店 / AppGallery 上架需 APP 备案（"境外应用"豁免需境外主体 + 服务器仅境外）；
- 腾讯地图 key 需自行申请，前端明文 key 有泄露风险（Free 档不做后端代理）；
- 两端均为在线套壳，断网不可用，不做离线业务数据承诺。
