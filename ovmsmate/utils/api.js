/**
 * OVMS Mate /api/v1 client for the native mini program.
 *
 * The web SPA authenticates with an HttpOnly cookie; the mini program uses a
 * personal access token (ovms_...) minted in Settings -> API Token. Both read
 * the exact same server-derived status, freshness, drives and charges.
 */

const DEFAULT_BASE = 'https://ovmsmate.com';
const TOKEN_KEY = 'ovmsmate_token';
const BASE_KEY = 'ovmsmate_api_base';

function getConfig() {
    try {
        const token = wx.getStorageSync(TOKEN_KEY) || '';
        const apiBase = (wx.getStorageSync(BASE_KEY) || DEFAULT_BASE).replace(/\/+$/, '');
        return { token, apiBase };
    } catch (_) {
        return { token: '', apiBase: DEFAULT_BASE };
    }
}

function setConfig(config) {
    if (typeof config.token === 'string') {
        wx.setStorageSync(TOKEN_KEY, config.token.trim());
    }
    if (typeof config.apiBase === 'string') {
        const cleaned = config.apiBase.trim().replace(/\/+$/, '');
        wx.setStorageSync(BASE_KEY, cleaned || DEFAULT_BASE);
    }
    const saved = getConfig();
    const app = getApp();
    if (app && app.globalData) {
        app.globalData.token = saved.token;
        app.globalData.apiBase = saved.apiBase;
    }
    return saved;
}

function clearToken() {
    wx.removeStorageSync(TOKEN_KEY);
    const app = getApp();
    if (app && app.globalData) {
        app.globalData.token = '';
    }
}

function withQuery(path, params) {
    const parts = [];
    Object.keys(params || {}).forEach(function (key) {
        const value = params[key];
        if (value === undefined || value === null || value === '') return;
        parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(value)));
    });
    return parts.length ? path + '?' + parts.join('&') : path;
}

function request(path, options) {
    const opts = options || {};
    const config = getConfig();
    if (!config.token) {
        return Promise.reject(Object.assign(new Error('尚未配置 API Token'), { code: 'NO_TOKEN' }));
    }
    return new Promise(function (resolve, reject) {
        wx.request({
            url: config.apiBase + path,
            method: opts.method || 'GET',
            data: opts.data,
            header: {
                Authorization: 'Bearer ' + config.token,
                Accept: 'application/json',
            },
            timeout: 15000,
            success: function (res) {
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    resolve(res.data);
                    return;
                }
                const body = res.data || {};
                const message = body.error || body.message || ('请求失败（' + res.statusCode + '）');
                const err = new Error(message);
                err.status = res.statusCode;
                err.code = body.code || '';
                if (res.statusCode === 401 || res.statusCode === 403) {
                    err.code = err.code || 'AUTH_FAILED';
                }
                reject(err);
            },
            fail: function (err) {
                reject(Object.assign(new Error(err.errMsg || '网络连接失败'), { code: 'NETWORK' }));
            },
        });
    });
}

module.exports = {
    DEFAULT_BASE: DEFAULT_BASE,
    getConfig: getConfig,
    setConfig: setConfig,
    clearToken: clearToken,
    me: function () {
        return request('/api/v1/me');
    },
    vehicles: function () {
        return request('/api/v1/vehicles');
    },
    status: function (vehicleId) {
        return request('/api/v1/vehicles/' + encodeURIComponent(vehicleId) + '/status');
    },
    metrics: function (vehicleId, params) {
        return request(withQuery('/api/v1/vehicles/' + encodeURIComponent(vehicleId) + '/metrics', params));
    },
    drives: function (vehicleId, params) {
        return request(withQuery('/api/v1/vehicles/' + encodeURIComponent(vehicleId) + '/drives', params));
    },
    drivePoints: function (vehicleId, driveId, params) {
        return request(withQuery(
            '/api/v1/vehicles/' + encodeURIComponent(vehicleId) + '/drives/' + encodeURIComponent(driveId) + '/points',
            params,
        ));
    },
    charges: function (vehicleId, params) {
        return request(withQuery('/api/v1/vehicles/' + encodeURIComponent(vehicleId) + '/charges', params));
    },
    chargePoints: function (vehicleId, chargeId, params) {
        return request(withQuery(
            '/api/v1/vehicles/' + encodeURIComponent(vehicleId) + '/charges/' + encodeURIComponent(chargeId) + '/points',
            params,
        ));
    },
    summary: function (vehicleId) {
        return request('/api/v1/vehicles/' + encodeURIComponent(vehicleId) + '/summary');
    },
    tariffs: function () {
        return request('/api/v1/tariffs');
    },
};
