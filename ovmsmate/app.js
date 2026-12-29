try {
  require('@tencent-ai/workbuddy-analytics').init({ applicationId: '__WORKBUDDY_APPLICATION_ID__' });
} catch (_) {}

const { getConfig } = require('./utils/api');

App({
    globalData: {
        appName: 'ovmsmate',
        apiBase: 'https://ovmsmate.com',
        token: '',
    },

    onLaunch() {
        const saved = getConfig();
        this.globalData.apiBase = saved.apiBase;
        this.globalData.token = saved.token;
    },
});
