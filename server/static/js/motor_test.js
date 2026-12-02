const cards = Array.from(document.querySelectorAll('.motor-card'));
const sliders = cards.map((card) => card.querySelector('.motor-slider'));
const previewStatus = document.getElementById('preview-status');
const regenSlider = document.getElementById('regen-torque');
const regenValue = document.getElementById('regen-value');
const regenPanel = regenSlider.closest('.master-regen');
const powerSliders = cards.map((card) => card.querySelector('.wheel-power-slider'));
const powerTotal = document.getElementById('power-total');
const powerTotalFill = document.getElementById('power-total-fill');
const powerPanel = powerTotal.closest('.master-power');
const POWER_TOTAL_MAX_KW = 80;
const transmissionToggle = document.getElementById('transmission-toggle');
const transmissionStatus = document.getElementById('transmission-status');
const transmissionDetail = document.getElementById('transmission-detail');
const transmissionDot = document.getElementById('transmission-dot');
let transmissionEnabled = false;
let enablePending = false;
let heartbeatPending = false;
let heartbeatTimer = null;

function wheelName(card) {
    return card.querySelector('h2').textContent;
}

function formatTorque(value) {
    return Number(value).toFixed(1);
}

function motorValues() {
    return Object.fromEntries(cards.map((card) => [card.dataset.motor, Number(card.querySelector('.motor-slider').value)]));
}

function powerLimits() {
    return Object.fromEntries(cards.map((card) => [card.dataset.motor, Number(card.querySelector('.wheel-power-slider').value)]));
}

function regenPercents() {
    return Object.fromEntries(cards.map((card) => [card.dataset.motor, Number(card.querySelector('.wheel-regen-slider').value)]));
}

function powerLimitTotal() {
    return powerSliders.reduce((sum, slider) => sum + Number(slider.value), 0);
}

function regenTorque() {
    // 0 or negative; normalise -0 so the server and display never see "-0.0".
    return Number(regenSlider.value) || 0;
}

function allDriveZero() {
    return sliders.every((slider) => Number(slider.value) === 0);
}

function allTorqueZero() {
    return allDriveZero() && regenTorque() === 0;
}

function setFill(slider) {
    const min = Number(slider.min);
    const max = Number(slider.max);
    slider.style.setProperty('--f', String((Number(slider.value) - min) / (max - min)));
}

function renderCard(card) {
    const slider = card.querySelector('.motor-slider');
    const value = Number(slider.value);
    const regen = regenTorque();
    const isRegen = regen !== 0;
    setFill(slider);
    card.classList.toggle('is-regen', isRegen);
    card.classList.toggle('is-active', isRegen || value !== 0);
    const regenShare = card.querySelector('.wheel-regen-slider');
    const percent = Number(regenShare.value);
    // While regen is applied each wheel is commanded its share of the regen torque, so show that.
    const wheelRegen = -regen * percent / 100;
    card.querySelector('.motor-value').value = isRegen ? (wheelRegen ? `−${formatTorque(wheelRegen)}` : formatTorque(0)) : formatTorque(value);
    card.querySelector('.value-caption').textContent = isRegen ? `REGEN · ${percent}%` : 'DRIVE';
    setFill(regenShare);
    card.querySelector('.wheel-regen-value').value = regenShare.value;
    slider.title = isRegen ? 'Regen overrides drive torque; return regen to zero to apply this slider' : '';
    const power = card.querySelector('.wheel-power-slider');
    setFill(power);
    card.querySelector('.wheel-power-value').value = power.value;
}

function renderMasterControls() {
    const regen = regenTorque();
    regenValue.value = regen ? `−${formatTorque(-regen)}` : formatTorque(0);
    // The fill grows from 0 on the right towards the minimum (-25) on the left.
    regenSlider.style.setProperty('--f', String(regen / Number(regenSlider.min)));
    regenPanel.classList.toggle('is-active', regen !== 0);
    const total = powerLimitTotal();
    powerTotal.value = String(total);
    powerTotalFill.style.setProperty('--f', String(total / POWER_TOTAL_MAX_KW));
    powerPanel.classList.toggle('is-full', total >= POWER_TOTAL_MAX_KW);
}

function renderAll() {
    cards.forEach(renderCard);
    renderMasterControls();
}

function zeroSliders() {
    sliders.forEach((slider) => { slider.value = '0'; });
    regenSlider.value = '0';
    renderAll();
}

function setTransmissionUi(enabled, status = '') {
    transmissionEnabled = enabled;
    transmissionToggle.textContent = enabled ? 'STOP' : 'Enable Transmission';
    transmissionToggle.setAttribute('aria-label', enabled ? 'Stop transmission' : 'Enable transmission');
    document.body.classList.toggle('is-live', enabled);
    transmissionToggle.classList.toggle('is-enabled', enabled);
    transmissionToggle.setAttribute('aria-pressed', String(enabled));
    transmissionStatus.textContent = enabled ? 'CAN0 transmission enabled' : 'Transmission disabled';
    transmissionDetail.textContent = status || (enabled
        ? '4 inverters · 10 ms frame period · zero torque on timeout'
        : 'CAN0 · 4 inverters · 10 ms frame period');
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
        values: motorValues(),
        regen_torque: regenTorque(),
        regen_percents: regenPercents(),
        power_limits: powerLimits(),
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
        window.alert('Set all four torque sliders and the regen slider to zero before enabling transmission.');
        return;
    }
    const limits = cards.map((card) => `${card.querySelector('.motor-code').textContent} ${card.querySelector('.wheel-power-slider').value} kW`);
    const summary = `Power limits: ${limits.join(', ')} (total ${powerLimitTotal()} of ${POWER_TOTAL_MAX_KW} kW)`;
    if (!window.confirm(`Enable CAN0 transmission to all four inverters?\n\n${summary}`)) return;

    enablePending = true;
    transmissionToggle.disabled = true;
    try {
        const result = await postControl(enabledBody(false));
        setTransmissionUi(true, result.status);
        previewStatus.textContent = 'Sending zero-torque commands; raise a slider to request torque';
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

transmissionToggle.addEventListener('click', () => {
    if (transmissionEnabled) {
        disableTransmission();
    } else if (!enablePending) {
        enableTransmission();
    }
});

regenSlider.addEventListener('input', () => {
    renderAll();
    const regen = regenTorque();
    const torque = regen ? `−${formatTorque(-regen)} regen on all wheels, overriding drive` : 'Regen off · drive sliders apply';
    previewStatus.textContent = transmissionEnabled ? `${torque} command` : `${torque} preview · transmission disabled`;
});

cards.forEach((card) => {
    const slider = card.querySelector('.motor-slider');
    const regenShare = card.querySelector('.wheel-regen-slider');
    regenShare.addEventListener('input', () => {
        renderCard(card);
        previewStatus.textContent = `${wheelName(card)}: regen share ${regenShare.value}%`;
    });
    const power = card.querySelector('.wheel-power-slider');
    power.addEventListener('input', () => {
        // Keep the four limits within the total: this wheel gets at most what the others leave.
        const others = powerLimitTotal() - Number(power.value);
        const capped = Number(power.value) > POWER_TOTAL_MAX_KW - others;
        if (capped) power.value = String(Math.max(0, POWER_TOTAL_MAX_KW - others));
        renderCard(card);
        renderMasterControls();
        previewStatus.textContent = `${wheelName(card)}: power limit ${power.value} kW`
            + (capped ? ` · capped, the four limits total ${POWER_TOTAL_MAX_KW} kW at most` : '');
    });
    slider.addEventListener('input', () => {
        renderCard(card);
        renderMasterControls();
        const torque = regenTorque() ? `${formatTorque(slider.value)} drive (overridden by regen)` : formatTorque(slider.value);
        previewStatus.textContent = transmissionEnabled
            ? `${wheelName(card)}: ${torque} command`
            : `${wheelName(card)}: ${torque} preview · transmission disabled`;
    });
});

document.getElementById('zero-all').addEventListener('click', () => {
    zeroSliders();
    previewStatus.textContent = transmissionEnabled
        ? 'Zero-torque commands being sent to all motors'
        : 'Torque sliders reset to zero · transmission disabled';
});

window.addEventListener('pagehide', () => {
    if (!transmissionEnabled) return;
    postControl({ enabled: false }, true).catch(() => {});
});

renderAll();

fetch('/api/motor-test/status')
    .then((response) => response.json())
    .then(async (status) => {
        // Torque and regen always start at zero on page load; power limits and regen shares are restored.
        if (status.power_limits) {
            cards.forEach((card) => {
                const limit = status.power_limits[card.dataset.motor];
                if (Number.isInteger(limit)) card.querySelector('.wheel-power-slider').value = String(limit);
            });
        }
        if (status.regen_percents) {
            cards.forEach((card) => {
                const percent = status.regen_percents[card.dataset.motor];
                if (Number.isInteger(percent)) card.querySelector('.wheel-regen-slider').value = String(percent);
            });
        }
        renderAll();
        if (status.enabled) {
            await postControl({ enabled: false });
            previewStatus.textContent = 'Previous transmission stopped; confirm to enable again';
        }
        if (status.error) previewStatus.textContent = status.error;
    })
    .catch(() => {});
