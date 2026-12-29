const api = require('../../utils/api');
const fmt = require('../../utils/format');

Page({
    data: {
        tab: 'drives',
        viewState: 'loading',
        errorText: '',
        showTokenHint: false,
        vehicleId: '',
        vehicleName: '',
        items: [],
        hasMore: false,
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

    onTabChange(event) {
        const tab = event.currentTarget.dataset.tab;
        if (!tab || tab === this.data.tab) return;
        this.setData({ tab: tab, viewState: 'loading', items: [] });
        this.load();
    },

    handleRetry() {
        this.load();
    },

    goSettings() {
        wx.switchTab({ url: '/pages/profile/profile' });
    },

    openDetail(event) {
        const id = event.currentTarget.dataset.id;
        const url = '/pages/detail/detail?type=' + this.data.tab
            + '&id=' + encodeURIComponent(id)
            + '&vehicleId=' + encodeURIComponent(this.data.vehicleId);
        wx.navigateTo({ url: url });
    },

    load() {
        const self = this;
        if (!api.getConfig().token) {
            this.setData({ viewState: 'auth', showTokenHint: true });
            return Promise.resolve();
        }
        this.setData({ viewState: 'loading', errorText: '', showTokenHint: false });
        return api.vehicles().then(function (res) {
            const vehicles = (res && res.vehicles) || [];
            if (!vehicles.length) {
                self.setData({ viewState: 'empty', items: [] });
                return;
            }
            const vehicle = vehicles[0];
            self.setData({ vehicleId: vehicle.id, vehicleName: vehicle.name || '未命名车辆' });
            const isDrive = self.data.tab === 'drives';
            const call = isDrive
                ? api.drives(vehicle.id, { limit: 50, offset: 0 })
                : api.charges(vehicle.id, { limit: 50, offset: 0 });
            return call.then(function (data) {
                const rows = (isDrive ? data.drives : data.charges) || [];
                const items = rows.map(function (row) {
                    return isDrive ? self.formatDrive(row) : self.formatCharge(row);
                });
                self.setData({
                    viewState: items.length ? 'ready' : 'empty',
                    items: items,
                    hasMore: rows.length >= 50,
                });
            });
        }).catch(function (err) {
            const text = fmt.errorMessage(err);
            self.setData({ viewState: 'error', errorText: text, showTokenHint: text.indexOf('Token') >= 0 });
        });
    },

    formatDrive(row) {
        const socStart = row.start_soc !== undefined && row.start_soc !== null ? Math.round(Number(row.start_soc)) + '%' : '—';
        const socEnd = row.end_soc !== undefined && row.end_soc !== null ? Math.round(Number(row.end_soc)) + '%' : '—';
        const eff = row.efficiency_wh_km !== undefined && row.efficiency_wh_km !== null
            ? fmt.formatNumber(row.efficiency_wh_km, 0) + ' Wh/km' : '—';
        return {
            id: row.id,
            dateText: fmt.formatDateTime(row.start_ms),
            primaryText: fmt.formatNumber(row.distance_km, 1) === '—' ? '行程' : fmt.formatNumber(row.distance_km, 1) + ' km',
            metaText: fmt.formatDuration(row.duration_s) + ' · ' + eff,
            socText: socStart + ' → ' + socEnd,
            energyText: fmt.formatNumber(row.energy_kwh, 1) === '—' ? '' : fmt.formatNumber(row.energy_kwh, 1) + ' kWh',
        };
    },

    formatCharge(row) {
        const socStart = row.start_soc !== undefined && row.start_soc !== null ? Math.round(Number(row.start_soc)) + '%' : '—';
        const socEnd = row.end_soc !== undefined && row.end_soc !== null ? Math.round(Number(row.end_soc)) + '%' : '—';
        const kwh = row.added_kwh_grid !== undefined && row.added_kwh_grid !== null
            ? row.added_kwh_grid : row.added_kwh_battery;
        const costText = row.cost !== undefined && row.cost !== null
            ? '¥' + fmt.formatNumber(row.cost, 2) : '费用待计算';
        const location = row.location || row.location_name || '充电';
        return {
            id: row.id,
            dateText: fmt.formatDateTime(row.start_ms),
            primaryText: fmt.formatNumber(kwh, 1) === '—' ? '充电' : '+' + fmt.formatNumber(kwh, 1) + ' kWh',
            metaText: location + ' · ' + fmt.formatDuration(row.duration_s),
            socText: socStart + ' → ' + socEnd,
            energyText: costText,
        };
    },
});
