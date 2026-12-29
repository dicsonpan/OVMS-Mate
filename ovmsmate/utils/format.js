/** Display-only formatting helpers. WXML calls none of these directly. */

function pad(n) {
    return n < 10 ? '0' + n : String(n);
}

function toDate(ms) {
    if (ms === null || ms === undefined || ms === '' || !isFinite(Number(ms))) return null;
    return new Date(Number(ms));
}

function formatTime(ms) {
    const d = toDate(ms);
    return d ? pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) : '—';
}

function formatDateTime(ms) {
    const d = toDate(ms);
    return d
        ? d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
        : '—';
}

function formatDuration(seconds) {
    if (seconds === null || seconds === undefined || !isFinite(Number(seconds))) return '—';
    const total = Math.max(0, Math.round(Number(seconds)));
    const hours = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    if (hours > 0) return hours + ' 小时 ' + mins + ' 分';
    if (mins > 0) return mins + ' 分钟';
    return total + ' 秒';
}

function formatNumber(value, digits) {
    if (value === null || value === undefined || value === '' || !isFinite(Number(value))) return '—';
    const d = digits === undefined ? 1 : digits;
    return Number(value).toFixed(d);
}

function formatAge(seconds) {
    if (seconds === null || seconds === undefined || !isFinite(Number(seconds))) return '未知';
    const s = Math.max(0, Math.round(Number(seconds)));
    if (s < 60) return s + ' 秒前';
    if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
    if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
    return Math.floor(s / 86400) + ' 天前';
}

const ACTIVITY_LABELS = {
    driving: '行驶中',
    charging: '充电中',
    connected: '已插枪',
    parked: '停放中',
    asleep: '休眠中',
    offline: '离线',
};

function activityLabel(activity) {
    return ACTIVITY_LABELS[activity] || '未知';
}

const PHASE_LABELS = {
    charging: '充电中',
    connected: '已连接',
    charged: '已充满',
    disconnected: '未连接',
    unknown: '未知',
};

function phaseLabel(phase) {
    return PHASE_LABELS[phase] || '未知';
}

function boolBadge(value, trueText, falseText) {
    if (value === true) return trueText || '是';
    if (value === false) return falseText || '否';
    return '最后已知';
}

function triStateText(value, whenTrue, whenFalse) {
    if (value === true) return whenTrue;
    if (value === false) return whenFalse;
    return '未上报';
}

function doorSummary(doors) {
    if (!doors) return '未上报';
    const pairs = [
        ['fl', '左前'], ['fr', '右前'], ['rl', '左后'], ['rr', '右后'],
        ['hood', '前舱盖'], ['trunk', '后备箱'], ['chargePort', '充电口'],
    ];
    const opened = [];
    pairs.forEach(function (pair) {
        if (doors[pair[0]] === true) opened.push(pair[1]);
    });
    if (opened.length) return '开启：' + opened.join('、');
    const reported = pairs.filter(function (pair) {
        return doors[pair[0]] === false;
    });
    if (reported.length === pairs.length) return '全部关闭';
    if (reported.length > 0) return '关闭 ' + reported.length + ' 处，其余未上报';
    return '未上报';
}

function errorMessage(err) {
    if (!err) return '加载失败，请重试';
    if (err.code === 'NO_TOKEN') return '尚未配置 API Token，请先在「我的」中填写';
    if (err.code === 'AUTH_FAILED') return 'Token 无效或已撤销，请重新配置';
    if (err.code === 'NETWORK') return '网络异常，请检查连接或合法域名配置';
    return err.message || '加载失败，请重试';
}

module.exports = {
    formatTime: formatTime,
    formatDateTime: formatDateTime,
    formatDuration: formatDuration,
    formatNumber: formatNumber,
    formatAge: formatAge,
    activityLabel: activityLabel,
    phaseLabel: phaseLabel,
    boolBadge: boolBadge,
    triStateText: triStateText,
    doorSummary: doorSummary,
    errorMessage: errorMessage,
};
