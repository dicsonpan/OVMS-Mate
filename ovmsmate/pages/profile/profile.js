const api = require('../../utils/api');
const fmt = require('../../utils/format');

Page({
    data: {
        tokenInput: '',
        baseInput: api.DEFAULT_BASE,
        hasToken: false,
        testState: 'idle',
        testText: '',
        accountEmail: '',
        scopesText: '',
        vehiclesCount: '—',
        drivesCount: '—',
        chargesCount: '—',
        totalKm: '—',
        totalCost: '—',
    },

    onShow() {
        const config = api.getConfig();
        this.setData({
            tokenInput: config.token,
            baseInput: config.apiBase,
            hasToken: !!config.token,
        });
        if (config.token) this.testConnection();
    },

    onTokenInput(event) {
        this.setData({ tokenInput: event.detail.value });
    },

    onBaseInput(event) {
        this.setData({ baseInput: event.detail.value });
    },

    saveConfig() {
        const saved = api.setConfig({
            token: this.data.tokenInput,
            apiBase: this.data.baseInput,
        });
        this.setData({ hasToken: !!saved.token, tokenInput: saved.token, baseInput: saved.apiBase });
        wx.showToast({ title: '已保存', icon: 'success' });
        this.testConnection();
    },

    pasteToken() {
        const self = this;
        wx.getClipboardData({
            success(res) {
                const text = String((res && res.data) || '').trim();
                if (!text) {
                    wx.showToast({ title: '剪贴板为空', icon: 'none' });
                    return;
                }
                if (text.indexOf('ovms_') !== 0) {
                    wx.showToast({ title: '请复制 ovms_ 开头的令牌', icon: 'none' });
                    return;
                }
                self.setData({ tokenInput: text });
                self.saveConfig();
            },
            fail() {
                wx.showToast({ title: '读取剪贴板失败，请手动粘贴', icon: 'none' });
            },
        });
    },

    clearToken() {
        api.clearToken();
        this.setData({
            tokenInput: '',
            hasToken: false,
            testState: 'idle',
            testText: '',
            accountEmail: '',
            scopesText: '',
        });
        wx.showToast({ title: '已清除令牌', icon: 'success' });
    },

    testConnection() {
        const self = this;
        this.setData({ testState: 'loading', testText: '正在验证令牌…' });
        return api.me().then(function (res) {
            const user = (res && res.user) || {};
            const scopes = (res && res.scopes) || [];
            self.setData({
                testState: 'ok',
                testText: '连接成功',
                accountEmail: user.email || '',
                scopesText: scopes.join(', '),
            });
            return self.loadSummary();
        }).catch(function (err) {
            self.setData({
                testState: 'error',
                testText: fmt.errorMessage(err),
                accountEmail: '',
                scopesText: '',
            });
        });
    },

    loadSummary() {
        const self = this;
        return api.vehicles().then(function (res) {
            const vehicles = (res && res.vehicles) || [];
            if (!vehicles.length) {
                self.setData({ vehiclesCount: '0' });
                return;
            }
            return api.summary(vehicles[0].id).then(function (s) {
                const d = s && s.drives ? s.drives : {};
                const c = s && s.charges ? s.charges : {};
                self.setData({
                    vehiclesCount: String(vehicles.length),
                    drivesCount: d.n !== undefined ? String(d.n) : '—',
                    chargesCount: c.n !== undefined ? String(c.n) : '—',
                    totalKm: fmt.formatNumber(d.km, 0) === '—' ? '—' : fmt.formatNumber(d.km, 0) + ' km',
                    totalCost: c.cost !== undefined && c.cost !== null ? '¥' + fmt.formatNumber(c.cost, 2) : '—',
                });
            });
        }).catch(function () {
            /* token works, summary is best-effort */
        });
    },
});
