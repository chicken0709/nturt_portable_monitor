const motorSelect = document.getElementById('motor-select');
const motorCard = document.getElementById('motor-card');
const torqueSlider = document.getElementById('motor-torque');
const motorValue = document.getElementById('motor-value');
const valueCaption = document.getElementById('value-caption');
const regenSlider = document.getElementById('regen-torque');
const regenValue = document.getElementById('regen-value');
const regenPanel = regenSlider.closest('.card-regen');
const powerSlider = document.getElementById('power-limit');
const powerValue = document.getElementById('power-value');
const previewStatus = document.getElementById('preview-status');
const transmissionToggle = document.getElementById('transmission-toggle');
const transmissionStatus = document.getElementById('transmission-status');
const transmissionDetail = document.getElementById('transmission-detail');
const transmissionDot = document.getElementById('transmission-dot');
const rpmValue = document.getElementById('rpm-value');
const torqueFbValue = document.getElementById('torque-fb-value');

// Inverter numbers in the /ws broadcast (INV1-4 = FL, FR, RL, RR).
const INVERTER_INDEX = { fl: 1, fr: 2, rl: 3, rr: 4 };
// FR and RL are mounted mirrored, so their reported speed is negated to read positive when driving forward.
const RPM_SIGN = { fl: 1, fr: -1, rl: -1, rr: 1 };
// Power limits are remembered per motor so switching back restores the last one used.
const powerLimits = { fl: 0, fr: 0, rl: 0, rr: 0 };
const FEEDBACK_STALE_S = 1;

let transmissionEnabled = false;
let enablePending = false;
let heartbeatPending = false;
let heartbeatTimer = null;

function selectedMotor() {
    return motorSelect.value;
}

function selectedOption() {
    return motorSelect.selectedOptions[0];
}

function motorName() {
    return selectedOption().textContent;
}

function motorCode() {
    return selectedOption().dataset.code;
}

function formatTorque(value) {
    return Number(value).toFixed(1);
}

function regenTorque() {
    // 0 or negative; normalise -0 so the server and display never see "-0.0".
    return Number(regenSlider.value) || 0;
}

function allTorqueZero() {
    return Number(torqueSlider.value) === 0 && regenTorque() === 0;
}

function setFill(slider, fraction) {
    const min = Number(slider.min);
    const max = Number(slider.max);
    slider.style.setProperty('--f', String(fraction ?? (Number(slider.value) - min) / (max - min)));
}

function render() {
    const drive = Number(torqueSlider.value);
    const regen = regenTorque();
    const isRegen = regen !== 0;
    setFill(torqueSlider);
    // The regen fill grows from 0 on the right towards the minimum (-25) on the left.
    setFill(regenSlider, regen / Number(regenSlider.min));
    setFill(powerSlider);
    motorCard.classList.toggle('is-rear', 'rear' in selectedOption().dataset);
    motorCard.classList.toggle('is-regen', isRegen);
    motorCard.classList.toggle('is-active', isRegen || drive !== 0);
    regenPanel.classList.toggle('is-active', isRegen);
    motorValue.value = isRegen ? `−${formatTorque(-regen)}` : formatTorque(drive);
    valueCaption.textContent = isRegen ? 'REGEN' : 'DRIVE';
    regenValue.value = isRegen ? `−${formatTorque(-regen)}` : formatTorque(0);
    powerValue.value = powerSlider.value;
    torqueSlider.title = isRegen ? 'Regen overrides drive torque; return regen to zero to apply this slider' : '';
    document.querySelectorAll('.chart-motor').forEach((el) => { el.textContent = motorCode(); });
}

function zeroSliders() {
    torqueSlider.value = '0';
    regenSlider.value = '0';
    render();
}

function setTransmissionUi(enabled, status = '') {
    transmissionEnabled = enabled;
    motorSelect.disabled = enabled;
    motorSelect.title = enabled ? 'Stop transmission to switch motors' : '';
    transmissionToggle.textContent = enabled ? 'STOP' : 'Enable Transmission';
    transmissionToggle.setAttribute('aria-label', enabled ? 'Stop transmission' : 'Enable transmission');
    document.body.classList.toggle('is-live', enabled);
    transmissionToggle.classList.toggle('is-enabled', enabled);
    transmissionToggle.setAttribute('aria-pressed', String(enabled));
    transmissionStatus.textContent = enabled ? `CAN0 transmission to ${motorCode()} enabled` : 'Transmission disabled';
    transmissionDetail.textContent = status || (enabled
        ? `${motorName()} · 10 ms frame period · zero torque on timeout`
        : 'CAN0 · one motor · 10 ms frame period');
    transmissionDot.classList.toggle('is-enabled', enabled);
}

function stopHeartbeat() {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
}

async function postControl(body, keepalive = false) {
    const response = await fetch('/api/motor-test/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        keepalive,
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.detail || 'CAN transmission request failed.');
    return result;
}

function enabledBody(heartbeat) {
    return {
        enabled: true,
        heartbeat,
        motor: selectedMotor(),
        torque: Number(torqueSlider.value),
        regen_torque: regenTorque(),
        power_limit: Number(powerSlider.value),
    };
}

async function sendHeartbeat() {
    if (!transmissionEnabled || heartbeatPending) return;
    heartbeatPending = true;
    try {
        const result = await postControl(enabledBody(true));
        if (transmissionEnabled && !result.enabled) {
            stopHeartbeat();
            zeroSliders();
            setTransmissionUi(false, result.status || 'Transmission stopped by the server');
            previewStatus.textContent = result.error || result.status || 'Transmission stopped';
        }
    } catch (error) {
        // A heartbeat that lands after the user disabled transmission is expected to fail.
        if (transmissionEnabled) {
            stopHeartbeat();
            zeroSliders();
            setTransmissionUi(false, 'Could not maintain the CAN control connection');
            previewStatus.textContent = error.message;
        }
    } finally {
        heartbeatPending = false;
    }
}

async function enableTransmission() {
    if (!allTorqueZero()) {
        window.alert('Set the torque and regen sliders to zero before enabling transmission.');
        return;
    }
    const summary = `Power limit: ${powerSlider.value} kW\nThe other three inverters are sent disabled zero-torque frames.`;
    if (!window.confirm(`Enable CAN0 transmission to ${motorName()} (${motorCode()})?\n\n${summary}`)) return;

    enablePending = true;
    transmissionToggle.disabled = true;
    motorSelect.disabled = true;
    try {
        const result = await postControl(enabledBody(false));
        setTransmissionUi(true, result.status);
        previewStatus.textContent = `${motorName()}: sending zero torque; raise the slider to request torque`;
        heartbeatTimer = setInterval(sendHeartbeat, 100);
    } catch (error) {
        setTransmissionUi(false, 'Transmission could not be enabled');
        previewStatus.textContent = error.message;
    } finally {
        enablePending = false;
        transmissionToggle.disabled = false;
    }
}

async function disableTransmission() {
    // Never blocked by an in-flight heartbeat: stopping must always go through.
    stopHeartbeat();
    zeroSliders();
    setTransmissionUi(false, 'Disabling…');
    try {
        const result = await postControl({ enabled: false });
        setTransmissionUi(false, result.status);
        previewStatus.textContent = result.error || 'Zero-torque frames sent; transmission disabled';
    } catch (error) {
        setTransmissionUi(false, 'Transmission disable request failed');
        previewStatus.textContent = `${error.message} · the server stops on its own within 0.5 s without heartbeats`;
    }
}

function commandPrefix() {
    return transmissionEnabled ? 'command' : 'preview · transmission disabled';
}

transmissionToggle.addEventListener('click', () => {
    if (transmissionEnabled) {
        disableTransmission();
    } else if (!enablePending) {
        enableTransmission();
    }
});

motorSelect.addEventListener('change', () => {
    // The dropdown is disabled while transmitting; this only runs with transmission off.
    zeroSliders();
    powerSlider.value = String(powerLimits[selectedMotor()]);
    render();
    setTransmissionUi(false);
    charts.forEach((chart) => chart.clear());
    renderInverterState(null);
    previewStatus.textContent = `${motorName()} selected · transmission disabled`;
});

torqueSlider.addEventListener('input', () => {
    render();
    const torque = regenTorque() ? `${formatTorque(torqueSlider.value)} drive (overridden by regen)` : formatTorque(torqueSlider.value);
    previewStatus.textContent = `${motorName()}: ${torque} ${commandPrefix()}`;
});

regenSlider.addEventListener('input', () => {
    render();
    const regen = regenTorque();
    const torque = regen ? `−${formatTorque(-regen)} regen, overriding drive` : 'Regen off · drive slider applies';
    previewStatus.textContent = `${motorName()}: ${torque} ${commandPrefix()}`;
});

powerSlider.addEventListener('input', () => {
    powerLimits[selectedMotor()] = Number(powerSlider.value);
    render();
    previewStatus.textContent = `${motorName()}: power limit ${powerSlider.value} kW`;
});

document.getElementById('zero-all').addEventListener('click', () => {
    zeroSliders();
    previewStatus.textContent = transmissionEnabled
        ? `Zero-torque commands being sent to ${motorName()}`
        : 'Torque sliders reset to zero · transmission disabled';
});

// Sends the Pi's time once. The server checks the clock and that an inverter is online first.
const sendRtcButton = document.getElementById('send-rtc');
sendRtcButton.addEventListener('click', async () => {
    sendRtcButton.disabled = true;
    try {
        const response = await fetch('/api/motor-test/send-rtc', {
            method: 'POST',
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.detail || 'request failed');
        const time = new Date(result.sent_ms).toLocaleString('sv-SE');
        previewStatus.textContent = `RTC sent: ${time}`;
    } catch (error) {
        previewStatus.textContent = `RTC not sent: ${error.message}`;
    } finally {
        sendRtcButton.disabled = false;
    }
});

window.addEventListener('pagehide', () => {
    if (!transmissionEnabled) return;
    postControl({ enabled: false }, true).catch(() => {});
});

// ---------------------------------------------------------------------------
// Live feedback charts: a rolling window of one value, drawn on a canvas.
// ---------------------------------------------------------------------------

const CHART_TEXT = '#a1a1aa';
const CHART_GRID = 'rgba(255, 255, 255, .07)';
const CHART_ZERO = 'rgba(255, 255, 255, .22)';

function niceStep(span, targetTicks) {
    const raw = span / targetTicks;
    const magnitude = 10 ** Math.floor(Math.log10(raw));
    const residual = raw / magnitude;
    const nice = residual >= 5 ? 10 : residual >= 2 ? 5 : residual >= 1 ? 2 : 1;
    return nice * magnitude;
}

class LiveChart {
    constructor(canvas, {
        decimals, minSpan, unit, windowS = 30, tickS = 5, yTicks = 4, includeZero = true, sampleMs = 0,
    }) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d');
        this.decimals = decimals;
        this.minSpan = minSpan;
        this.unit = unit;
        this.windowMs = windowS * 1000;
        this.windowS = windowS;
        this.tickS = tickS; // x-axis label spacing
        this.yTicks = yTicks;
        this.includeZero = includeZero; // false: fit the y-axis to the data (e.g. temperatures)
        this.sampleMs = sampleMs; // keep at most one point per sampleMs, for long windows
        this.points = []; // { t: ms, v: number | null }, null breaks the line
        this.hoverX = null;
        this.color = '#38bdf8';
        new ResizeObserver(() => this.resize()).observe(canvas.parentElement);
        canvas.addEventListener('pointermove', (event) => {
            this.hoverX = event.offsetX;
            this.draw();
        });
        canvas.addEventListener('pointerleave', () => {
            this.hoverX = null;
            this.draw();
        });
    }

    resize() {
        const { width, height } = this.canvas.parentElement.getBoundingClientRect();
        const dpr = window.devicePixelRatio || 1;
        this.width = width;
        this.height = height;
        this.canvas.width = Math.round(width * dpr);
        this.canvas.height = Math.round(height * dpr);
        this.canvas.style.width = `${width}px`;
        this.canvas.style.height = `${height}px`;
        this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        this.draw();
    }

    clear() {
        this.points = [];
        this.draw();
    }

    push(t, v) {
        // Only one null in a row is needed to break the line.
        const last = this.points[this.points.length - 1];
        if (v === null && last && last.v === null) return;
        if (this.sampleMs && v !== null && last && last.v !== null && t - last.t < this.sampleMs) return;
        this.points.push({ t, v });
        const cutoff = t - this.windowMs;
        while (this.points.length > 1 && this.points[1].t < cutoff) this.points.shift();
    }

    range() {
        const values = this.points.filter((p) => p.v !== null).map((p) => p.v);
        if (!this.includeZero) {
            // Centre the minimum span on the data instead of anchoring it on zero.
            const mid = values.length ? (Math.min(...values) + Math.max(...values)) / 2 : 0;
            const lo = Math.min(mid - this.minSpan / 2, ...values);
            const hi = Math.max(mid + this.minSpan / 2, ...values);
            const step = niceStep(hi - lo, this.yTicks);
            return { lo: Math.floor(lo / step) * step, hi: Math.ceil(hi / step) * step, step };
        }
        let lo = Math.min(0, ...values);
        let hi = Math.max(0, ...values);
        if (hi - lo < this.minSpan) {
            // Keep a fixed minimum span, anchored on zero when the data is one-signed.
            if (lo < 0 && hi > 0) {
                const pad = (this.minSpan - (hi - lo)) / 2;
                lo -= pad;
                hi += pad;
            } else if (lo < 0) {
                lo = hi - this.minSpan;
            } else {
                hi = lo + this.minSpan;
            }
        }
        const step = niceStep(hi - lo, this.yTicks);
        return { lo: Math.floor(lo / step) * step, hi: Math.ceil(hi / step) * step, step };
    }

    draw() {
        const { ctx, width: w, height: h } = this;
        if (!w || !h) return;
        ctx.clearRect(0, 0, w, h);
        const pad = { left: 52, right: 12, top: 8, bottom: 22 };
        const plotW = w - pad.left - pad.right;
        const plotH = h - pad.top - pad.bottom;
        const now = performance.now();
        const { lo, hi, step } = this.range();
        const x = (t) => pad.left + plotW * (1 - (now - t) / this.windowMs);
        const y = (v) => pad.top + plotH * (1 - (v - lo) / (hi - lo));

        // Recessive grid and axis labels.
        ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
        ctx.fillStyle = CHART_TEXT;
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        ctx.lineWidth = 1;
        for (let v = lo; v <= hi + step / 2; v += step) {
            const yy = Math.round(y(v)) + 0.5;
            ctx.strokeStyle = Math.abs(v) < step / 2 ? CHART_ZERO : CHART_GRID;
            ctx.beginPath();
            ctx.moveTo(pad.left, yy);
            ctx.lineTo(w - pad.right, yy);
            ctx.stroke();
            ctx.fillText(Math.abs(v) < step / 2 ? '0' : String(Number(v.toFixed(6))), pad.left - 8, yy);
        }
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        for (let s = this.windowS; s >= 0; s -= this.tickS) {
            const xx = pad.left + plotW * (1 - s / this.windowS);
            ctx.textAlign = s === this.windowS ? 'left' : s === 0 ? 'right' : 'center';
            const label = s % 60 === 0 && s >= 60 ? `−${s / 60}m` : `−${s}s`;
            ctx.fillText(s === 0 ? 'now' : label, xx, h - pad.bottom + 6);
        }

        // The series: a 2px line, broken where feedback was missing.
        ctx.save();
        ctx.beginPath();
        ctx.rect(pad.left, pad.top - 2, plotW, plotH + 4);
        ctx.clip();
        ctx.strokeStyle = this.color;
        ctx.lineWidth = 2;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.beginPath();
        let drawing = false;
        for (const p of this.points) {
            if (p.v === null) {
                drawing = false;
                continue;
            }
            if (drawing) ctx.lineTo(x(p.t), y(p.v));
            else ctx.moveTo(x(p.t), y(p.v));
            drawing = true;
        }
        ctx.stroke();
        ctx.restore();

        // Hover: crosshair on the nearest sample with a value tooltip.
        if (this.hoverX === null || this.hoverX < pad.left) return;
        let nearest = null;
        for (const p of this.points) {
            if (p.v === null) continue;
            if (!nearest || Math.abs(x(p.t) - this.hoverX) < Math.abs(x(nearest.t) - this.hoverX)) nearest = p;
        }
        if (!nearest) return;
        const px = x(nearest.t);
        const py = y(nearest.v);
        ctx.strokeStyle = 'rgba(255, 255, 255, .3)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(Math.round(px) + 0.5, pad.top);
        ctx.lineTo(Math.round(px) + 0.5, pad.top + plotH);
        ctx.stroke();
        ctx.fillStyle = this.color;
        ctx.strokeStyle = '#18181b';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(px, py, 5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        const label = `${nearest.v.toFixed(this.decimals)} ${this.unit} · −${((now - nearest.t) / 1000).toFixed(1)}s`;
        ctx.font = '600 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
        const tw = ctx.measureText(label).width + 16;
        const tx = Math.min(Math.max(px - tw / 2, pad.left), w - pad.right - tw);
        const ty = py - 34 < pad.top ? py + 12 : py - 34;
        ctx.fillStyle = 'rgba(9, 9, 11, .92)';
        ctx.strokeStyle = '#3f3f46';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(tx, ty, tw, 24, 6);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#f4f4f5';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, tx + 8, ty + 12);
    }
}

const rpmChart = new LiveChart(document.getElementById('rpm-chart'), { decimals: 0, minSpan: 500, unit: 'RPM' });
const torqueChart = new LiveChart(document.getElementById('torque-chart'), { decimals: 1, minSpan: 10, unit: 'Nm' });
const motorTempChart = new LiveChart(document.getElementById('motor-temp-chart'), {
    decimals: 1, minSpan: 10, unit: '°C', windowS: 300, tickS: 60, yTicks: 2, includeZero: false, sampleMs: 1000,
});
const charts = [rpmChart, torqueChart, motorTempChart];

function chartColor() {
    // Line colour follows the motor's accent: front blue, rear green.
    return getComputedStyle(motorCard).getPropertyValue('--accent-line').trim() || '#38bdf8';
}

function setFeedbackReadout(output, value, decimals) {
    output.value = value === null ? '—' : value.toFixed(decimals);
    output.closest('.chart-panel').classList.toggle('is-stale', value === null);
}

// ---------------------------------------------------------------------------
// Status of the selected inverter, as on the dynamic dashboard.
// ---------------------------------------------------------------------------

// Status1 byte 1 error codes, as decoded on the other dashboards.
const INVERTER_ERRORS = {
    0: 'No error',
    1: 'Instantaneous overcurrent (INSTANT_OC)',
    2: 'RMS overcurrent (RMS_OC)',
    3: 'Inverter over-temperature (INV_OT)',
    4: 'Motor over-temperature (MOT_OT)',
    5: 'Encoder error (ENC)',
    6: 'CAN timeout (CAN_OT)',
    7: 'Gate driver error (GATE)',
    8: 'Hardware overcurrent (HW_OC)',
};
const inverterState = document.getElementById('inverter-state');
const stateErrorText = document.getElementById('state-error-text');
const stateErrorCode = document.getElementById('state-error-code');
const heartbeatDot = document.getElementById('heartbeat-dot');
const inverterFields = [
    ['inv-torque', 'torque', 2, ' Nm'],
    ['inv-dc-voltage', 'dc_voltage', 1, ' V'],
    ['inv-dc-current', 'dc_current', 1, ' A'],
    ['inv-mos-temp', 'mos_temp', 1, ' °C'],
    ['inv-mcu-temp', 'mcu_temp', 1, ' °C'],
    ['inv-motor-temp', 'motor_temp', 1, ' °C'],
].map(([id, key, decimals, unit]) => ({ el: document.getElementById(id), key, decimals, unit }));
const heartbeatValue = document.getElementById('inv-heartbeat');

function renderInverterState(inverter) {
    // inverter is this motor's broadcast entry, or null when its Status1 is not fresh.
    // Status1 byte 0 bits: 1 ready, 2 enabled, 3 fault, 4 HV; byte 1 is the error code.
    const status = inverter?.status;
    const valid = Array.isArray(status) && status.length >= 2;
    inverterState.classList.toggle('is-stale', !valid);
    const flags = valid ? {
        ready: (status[0] >> 1) & 1,
        enabled: (status[0] >> 2) & 1,
        fault: (status[0] >> 3) & 1,
        hv: (status[0] >> 4) & 1,
    } : {};
    inverterState.querySelectorAll('.state-flag').forEach((el) => {
        el.classList.toggle('is-on', Boolean(flags[el.dataset.flag]));
    });
    if (valid) {
        const code = status[1];
        stateErrorText.textContent = INVERTER_ERRORS[code] ?? 'Unknown error';
        stateErrorCode.textContent = `0x${code.toString(16).toUpperCase().padStart(4, '0')}`;
        inverterState.classList.toggle('has-error', code !== 0 || Boolean(flags.fault));
    } else {
        stateErrorText.textContent = 'No inverter status';
        stateErrorCode.textContent = '';
        inverterState.classList.remove('has-error');
    }

    inverterFields.forEach(({ el, key, decimals, unit }) => {
        const value = inverter?.[key];
        el.textContent = Number.isFinite(value) ? `${value.toFixed(decimals)}${unit}` : '—';
    });
    const heartbeat = inverter?.heartbeat;
    heartbeatValue.textContent = heartbeat === true ? 'OK' : heartbeat === false ? 'Fail' : '—';
    heartbeatValue.className = heartbeat === true ? 'is-ok' : heartbeat === false ? 'is-bad' : '';
    heartbeatDot.className = `heartbeat-dot${heartbeat === true ? ' is-ok' : heartbeat === false ? ' is-bad' : ''}`;
}

function handleBroadcast(data) {
    const inverter = data.inverters?.[INVERTER_INDEX[selectedMotor()]];
    // Feedback counts as live only while the bus is up and this inverter reported within the last second.
    const fresh = Boolean(
        inverter && data.vehicle_connected && inverter.last_update && data.last_data_time
        && data.last_data_time - inverter.last_update <= FEEDBACK_STALE_S,
    );
    // `|| 0` keeps a flipped 0 from showing as -0.
    const rpm = fresh && Number.isFinite(inverter.speed) ? (RPM_SIGN[selectedMotor()] * inverter.speed) || 0 : null;
    const torque = fresh && Number.isFinite(inverter.torque) ? inverter.torque : null;
    const t = performance.now();
    rpmChart.push(t, rpm);
    torqueChart.push(t, torque);
    setFeedbackReadout(rpmValue, rpm, 0);
    setFeedbackReadout(torqueFbValue, torque, 1);
    motorTempChart.push(t, fresh && Number.isFinite(inverter.motor_temp) ? inverter.motor_temp : null);
    renderInverterState(fresh ? inverter : null);
}

function drawCharts() {
    const color = chartColor();
    charts.forEach((chart) => {
        chart.color = color;
        chart.draw();
    });
    requestAnimationFrame(drawCharts);
}

function connectFeedback() {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${window.location.host}/ws`);
    ws.addEventListener('message', (event) => {
        try {
            handleBroadcast(JSON.parse(event.data));
        } catch {
            // Ignore malformed frames; the next broadcast arrives within 50 ms.
        }
    });
    ws.addEventListener('close', () => {
        handleBroadcast({});
        setTimeout(connectFeedback, 1000);
    });
}

render();
requestAnimationFrame(drawCharts);
connectFeedback();

fetch('/api/motor-test/status')
    .then((response) => response.json())
    .then(async (status) => {
        // Torque and regen always start at zero on page load; the selected motor and power limits are restored.
        if (status.power_limits) {
            Object.keys(powerLimits).forEach((motor) => {
                const limit = status.power_limits[motor];
                if (Number.isInteger(limit)) powerLimits[motor] = limit;
            });
        }
        if (status.motor in powerLimits) motorSelect.value = status.motor;
        powerSlider.value = String(powerLimits[selectedMotor()]);
        render();
        setTransmissionUi(false);
        if (status.enabled) {
            await postControl({ enabled: false });
            previewStatus.textContent = 'Previous transmission stopped; confirm to enable again';
        }
        if (status.error) previewStatus.textContent = status.error;
    })
    .catch(() => {});
