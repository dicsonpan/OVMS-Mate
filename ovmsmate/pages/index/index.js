const api = require('../../utils/api');
const fmt = require('../../utils/format');

const ACTIVITY_CLASS = {
    driving: 'badge-drive',
    charging: 'badge-charge',
    connected: 'badge-charge',
    parked: 'badge-park',
    asleep: 'badge-idle',
    offline: 'badge-idle',
};

function tone(value, goodWhen, neutralText) {
    if (value === null || value === undefined) return { value: neutralText || '未上报', tone: 'neutral' };
    return { value: value ? goodWhen[0] : goodWhen[1], tone: value ? goodWhen[2] : goodWhen[3] };
}

Page({
    data: {
        viewState: 'loading',
        errorText: '',
        showTokenHint: false,
        vehicles: [],
        vehicleNames: [],
        vehicleIndex: 0,
        vehicleId: '',
        vehicleName: '',
        activityText: '—',
        activityClass: 'badge-idle',
        confidenceText: '',
        freshnessLive: true,
        freshnessText: '',
        socText: '—',
        socWidth: '0%',
        rangeText: '—',
        speedText: '—',
        powerText: '—',
        odometerText: '—',
        flags: [],
        updatedText: '',
    },

    onShow() {
        this.load();
    },

    onPullDownRefresh() {
        const self = this;
        this.load().then(function () {
            wx.stopPullDownRefresh();
        });
    },

    handleRefresh() {
        this.load();
    },

    onVehicleChange(event) {
        const index = Number(event.detail.value);
        if (!isFinite(index) || index === this.data.vehicleIndex) return;
        this.setData({ vehicleIndex: index, viewState: 'loading' });
        this.loadStatus();
    },

    goSettings() {
        wx.switchTab({ url: '/pages/profile/profile' });
    },

    load() {
        const self = this;
        if (!api.getConfig().token) {
            this.setData({ viewState: 'auth', showTokenHint: true });
            return Promise.resolve();
        }
        this.setData({ viewState: 'loading', errorText: '', showTokenHint: false });
        return api.vehicles().then(function (res) {
            const raw = (res && res.vehicles) || [];
            const vehicles = raw.map(function (v) {
                return {
                    id: v.id,
                    name: v.name || '未命名车辆',
                    soc: v.soc,
                    range_est_km: v.range_est_km,
                    speed_kmh: v.speed_kmh,
                    charge_power_kw: v.charge_power_kw,
                    odometer_km: v.odometer_km,
                    data_age_s: v.data_age_s,
                };
            });
            if (!vehicles.length) {
                self.setData({ viewState: 'empty', vehicles: [], vehicleNames: [] });
                return;
            }
            let index = self.data.vehicleIndex;
            if (self.data.vehicleId) {
                const found = vehicles.findIndex(function (v) { return v.id === self.data.vehicleId; });
                if (found >= 0) index = found;
            }
            if (index >= vehicles.length) index = 0;
            self.setData({
                vehicles: vehicles,
                vehicleNames: vehicles.map(function (v) { return v.name; }),
                vehicleIndex: index,
            });
            return self.loadStatus();
        }).catch(function (err) {
            const text = fmt.errorMessage(err);
            self.setData({ viewState: 'error', errorText: text, showTokenHint: text.indexOf('Token') >= 0 });
        });
    },

    loadStatus() {
        const self = this;
        const vehicles = this.data.vehicles;
        const index = this.data.vehicleIndex;
        const vehicle = vehicles[index];
        if (!vehicle) {
            this.setData({ viewState: 'empty' });
            return Promise.resolve();
        }
        return api.status(vehicle.id).then(function (res) {
            const status = (res && res.status) || null;
            const v = vehicle;
            const fresh = status && status.freshness ? status.freshness : null;
            const live = fresh ? !!fresh.live : false;
            const confidence = status ? status.confidence : 'unknown';
            const age = fresh ? fresh.ageSeconds : v.data_age_s;
            const soc = (status && status.signals && status.signals['v.b.soc']) || v.soc;
            const socNum = Number(soc);
            const socOk = isFinite(socNum) && socNum >= 0 && socNum <= 100;
            const power = Number(v.charge_power_kw);
            const speed = Number(v.speed_kmh);

            const flags = [];
            if (status) {
                const lock = tone(status.locked, ['已锁定', '未锁定', 'ok', 'warn'], '最后已知');
                flags.push({ label: '车辆锁止', value: lock.value, tone: lock.tone });
                flags.push({
                    label: '车门状态',
                    value: fmt.doorSummary(status.doors),
                    tone: status.anyOpen ? 'warn' : 'ok',
                });
                const charge = status.charging || {};
                const pilotText = charge.pilotA !== null && charge.pilotA !== undefined
                    ? ' · ' + fmt.formatNumber(charge.pilotA, 0) + 'A'
                    : '';
                flags.push({
                    label: '充电状态',
                    value: fmt.phaseLabel(charge.phase) + pilotText,
                    tone: charge.active ? 'ok' : 'neutral',
                });
                flags.push({
                    label: 'V3 连接',
                    value: status.v3Connected === true ? '已连接' : status.v3Connected === false ? '未连接' : '未上报',
                    tone: status.v3Connected === true ? 'ok' : 'neutral',
                });
                flags.push({
                    label: '采集模式',
                    value: status.pollerMode !== null && status.pollerMode !== undefined
                        ? 'Pollermode ' + status.pollerMode : '未上报',
                    tone: 'neutral',
                });
                const gps = fresh && fresh.gpsFix;
                flags.push({
                    label: '定位',
                    value: gps
                        ? '已锁定' + (fresh.satCount ? ' · ' + fresh.satCount + ' 星' : '')
                        : '无 GNSS 定位',
                    tone: gps ? 'ok' : 'neutral',
                });
            }

            self.setData({
                viewState: 'ready',
                vehicleId: v.id,
                vehicleName: (res && res.vehicle && res.vehicle.name) || v.name,
                activityText: status ? fmt.activityLabel(status.activity) : '尚无遥测',
                activityClass: status ? (ACTIVITY_CLASS[status.activity] || 'badge-idle') : 'badge-idle',
                confidenceText: confidence === 'live' ? '实时数据' : confidence === 'last-known' ? '最后已知' : '状态未知',
                freshnessLive: live,
                freshnessText: fresh ? fmt.formatAge(age) : '等待数据',
                socText: socOk ? fmt.formatNumber(socNum, 0) : '—',
                socWidth: socOk ? Math.max(0, Math.min(100, socNum)) + '%' : '0%',
                rangeText: fmt.formatNumber(v.range_est_km, 0) === '—' ? '—' : fmt.formatNumber(v.range_est_km, 0) + ' km',
                speedText: fmt.formatNumber(speed, 0) === '—' ? '—' : fmt.formatNumber(speed, 0) + ' km/h',
                powerText: fmt.formatNumber(v.charge_power_kw, 1) === '—' ? '—' : fmt.formatNumber(v.charge_power_kw, 1) + ' kW',
                odometerText: fmt.formatNumber(v.odometer_km, 0) === '—' ? '—' : fmt.formatNumber(v.odometer_km, 0) + ' km',
                flags: flags,
                updatedText: status && status.ts ? fmt.formatTime(status.ts) : '—',
            });
        }).catch(function (err) {
            const text = fmt.errorMessage(err);
            self.setData({ viewState: 'error', errorText: text, showTokenHint: text.indexOf('Token') >= 0 });
        });
    },
});
