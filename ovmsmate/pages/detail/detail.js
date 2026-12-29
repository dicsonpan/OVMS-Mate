const api = require('../../utils/api');
const fmt = require('../../utils/format');

Page({
    data: {
        type: 'drive',
        id: '',
        vehicleId: '',
        viewState: 'loading',
        errorText: '',
        title: '详情',
        subtitle: '',
        metrics: [],
        chartTitle: '',
        chartNote: '',
        bars: [],
    },

    onLoad(options) {
        this.setData({
            type: options.type === 'charge' ? 'charge' : 'drive',
            id: decodeURIComponent(options.id || ''),
            vehicleId: decodeURIComponent(options.vehicleId || ''),
        });
        this.load();
    },

    handleRetry() {
        this.load();
    },

    load() {
        const self = this;
        const isDrive = this.data.type === 'drive';
        const vid = this.data.vehicleId;
        const id = this.data.id;
        if (!vid || !id) {
            this.setData({ viewState: 'error', errorText: '缺少记录参数' });
            return Promise.resolve();
        }
        this.setData({ viewState: 'loading', errorText: '' });

        const pointsCall = isDrive
            ? api.drivePoints(vid, id, { max: 500 })
            : api.chargePoints(vid, id, { limit: 5000 });
        const listCall = isDrive
            ? api.drives(vid, { limit: 50, offset: 0 })
            : api.charges(vid, { limit: 50, offset: 0 });

        return Promise.all([
            pointsCall,
            listCall.catch(function () { return {}; }),
        ]).then(function (results) {
            const points = (results[0] && results[0].points) || [];
            const rows = (isDrive ? results[1].drives : results[1].charges) || [];
            const row = rows.find(function (r) { return r.id === id; }) || {};
            const metrics = [];
            let bars = [];
            let chartTitle = isDrive ? '速度曲线' : '充电功率曲线';

            if (isDrive) {
                metrics.push({ label: '行驶距离', value: fmt.formatNumber(row.distance_km, 1) + ' km' });
                metrics.push({ label: '行驶时长', value: fmt.formatDuration(row.duration_s) });
                metrics.push({ label: '耗电', value: fmt.formatNumber(row.energy_kwh, 1) + ' kWh' });
                metrics.push({ label: '平均能耗', value: fmt.formatNumber(row.efficiency_wh_km, 0) + ' Wh/km' });
                metrics.push({
                    label: '电量变化',
                    value: fmt.formatNumber(row.start_soc, 0) + '% → ' + fmt.formatNumber(row.end_soc, 0) + '%',
                });
                bars = self.buildBars(points, 'speed_kmh');
                chartTitle = '速度曲线（km/h）';
            } else {
                metrics.push({ label: '电网充电量', value: fmt.formatNumber(row.added_kwh_grid, 1) + ' kWh' });
                metrics.push({ label: '电池增量', value: fmt.formatNumber(row.added_kwh_battery, 1) + ' kWh' });
                metrics.push({ label: '充电时长', value: fmt.formatDuration(row.duration_s) });
                metrics.push({
                    label: '费用',
                    value: row.cost !== undefined && row.cost !== null ? '¥' + fmt.formatNumber(row.cost, 2) : '待计算',
                });
                metrics.push({
                    label: '电量变化',
                    value: fmt.formatNumber(row.start_soc, 0) + '% → ' + fmt.formatNumber(row.end_soc, 0) + '%',
                });
                bars = self.buildBars(points, 'grid_power_kw', 'power_kw');
                chartTitle = '充电功率曲线（kW）';
                if (row.cost_breakdown && row.cost_breakdown.length) {
                    metrics.push({ label: '电价分段', value: row.cost_breakdown.length + ' 段' });
                }
            }
            metrics.push({ label: '曲线采样点', value: String(points.length) });

            const startMs = row.start_ms || (points[0] && points[0].ts_ms);
            const endMs = row.end_ms || (points[points.length - 1] && points[points.length - 1].ts_ms);
            self.setData({
                viewState: 'ready',
                title: isDrive ? '行程详情' : '充电详情',
                subtitle: fmt.formatDateTime(startMs) + ' — ' + fmt.formatTime(endMs),
                metrics: metrics,
                chartTitle: chartTitle,
                chartNote: bars.length ? '按采样序列均匀抽取，最多 40 根柱' : '暂无曲线数据',
                bars: bars,
            });
        }).catch(function (err) {
            self.setData({ viewState: 'error', errorText: fmt.errorMessage(err) });
        });
    },

    buildBars(points, primaryKey, fallbackKey) {
        if (!points || !points.length) return [];
        const values = [];
        for (let i = 0; i < points.length; i += 1) {
            let v = Number(points[i][primaryKey]);
            if (!isFinite(v) && fallbackKey) v = Number(points[i][fallbackKey]);
            if (isFinite(v) && v >= 0) values.push(v);
        }
        if (!values.length) return [];
        const max = Math.max.apply(null, values) || 1;
        const stride = Math.max(1, Math.ceil(values.length / 40));
        const bars = [];
        for (let i = 0; i < values.length && bars.length < 40; i += stride) {
            const pct = Math.max(4, Math.round((values[i] / max) * 100));
            bars.push({ id: 'b' + bars.length, height: pct + '%', value: fmt.formatNumber(values[i], 1) });
        }
        return bars;
    },
});
