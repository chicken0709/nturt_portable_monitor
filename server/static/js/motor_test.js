const cards = Array.from(document.querySelectorAll('.motor-card'));
const sliders = cards.map((card) => card.querySelector('.motor-slider'));
const previewStatus = document.getElementById('preview-status');
const regenMaster = document.getElementById('regen-master');
const regenMasterState = document.getElementById('regen-master-state');
const powerSlider = document.getElementById('power-limit');
const powerValue = document.getElementById('power-value');
const transmissionToggle = document.getElementById('transmission-toggle');
const transmissionStatus = document.getElementById('transmission-status');
const transmissionDetail = document.getElementById('transmission-detail');
const transmissionDot = document.getElementById('transmission-dot');
const regen = { fl: false, fr: false, rl: false, rr: false };
let transmissionEnabled = false;
let enablePending = false;
let heartbeatPending = false;
let heartbeatTimer = null;

function wheelName(card) {
    return card.querySelector('h2').textContent;
}

function formatNm(value) {
    return Number(value).toFixed(1);
}

function motorValues() {
    return Object.fromEntries(cards.map((card) => [card.dataset.motor, Number(card.querySelector('.motor-slider').value)]));
}

function allTorqueZero() {
    return sliders.every((slider) => Number(slider.value) === 0);
}

function setFill(slider) {
    const min = Number(slider.min);
    const max = Number(slider.max);
    slider.style.setProperty('--f', String((Number(slider.value) - min) / (max - min)));
}

function renderCard(card) {
    const slider = card.querySelector('.motor-slider');
    const value = Number(slider.value);
    const isRegen = regen[card.dataset.motor];
    const toggle = card.querySelector('.regen-toggle');
    setFill(slider);
    card.classList.toggle('is-regen', isRegen);
    card.classList.toggle('is-active', value !== 0);
    card.querySelector('.motor-value').value = isRegen && value ? `−${formatNm(value)}` : formatNm(value);
    card.querySelector('.value-caption').textContent = isRegen ? 'REGEN · Nm' : 'DRIVE · Nm';
    card.querySelector('.slider-area .scale-label').textContent = isRegen ? '−20' : '20';
    toggle.textContent = isRegen ? 'Regen on' : 'Regen off';
    toggle.setAttribute('aria-pressed', String(isRegen));
    toggle.disabled = value !== 0;
    toggle.title = value !== 0 ? 'Return this torque slider to zero to switch regen' : '';
}

function renderMasterControls() {
    const unlocked = allTorqueZero();
    const regenCount = Object.values(regen).filter(Boolean).length;
    const masterState = regenCount === 0 ? 'false' : regenCount === 4 ? 'true' : 'mixed';
    regenMaster.setAttribute('aria-checked', masterState);
    regenMasterState.textContent = {
        false: 'Off · drive torque',
        true: 'On · negative torque',
        mixed: `Mixed · ${regenCount} of 4 wheels`,
    }[masterState];
    regenMaster.disabled = !unlocked;
    regenMaster.title = unlocked ? '' : 'Return all torque sliders to zero to use the master switch';
    powerValue.value = powerSlider.value;
    setFill(powerSlider);
    powerSlider.disabled = !unlocked;
    powerSlider.title = unlocked ? '' : 'Return all torque sliders to zero to change the power limit';
}

function renderAll() {
    cards.forEach(renderCard);
    renderMasterControls();
}

function zeroSliders() {
    sliders.forEach((slider) => { slider.value = '0'; });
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
        regen: { ...regen },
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
        window.alert('Set all four torque sliders to zero before enabling transmission.');
        return;
    }
    const regenWheels = cards.filter((card) => regen[card.dataset.motor]).map(wheelName);
    const summary = [
        `Power limit: ${powerSlider.value} kW`,
        `Regen (negative torque): ${regenWheels.length ? regenWheels.join(', ') : 'none'}`,
    ].join('\n');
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

regenMaster.addEventListener('click', () => {
    if (!allTorqueZero()) return;
    // Off or mixed -> all on; all on -> all off.
    const turnOn = !Object.values(regen).every(Boolean);
    Object.keys(regen).forEach((wheel) => { regen[wheel] = turnOn; });
    renderAll();
    previewStatus.textContent = turnOn ? 'Regen on for all wheels (negative torque)' : 'Regen off for all wheels (drive torque)';
});

powerSlider.addEventListener('input', () => {
    if (!allTorqueZero()) return;
    renderMasterControls();
    previewStatus.textContent = `Power limit ${powerSlider.value} kW for all wheels`;
});

cards.forEach((card) => {
    const slider = card.querySelector('.motor-slider');
    const wheel = card.dataset.motor;
    slider.addEventListener('input', () => {
        renderCard(card);
        renderMasterControls();
        const torque = `${regen[wheel] ? '−' : ''}${formatNm(slider.value)} Nm`;
        previewStatus.textContent = transmissionEnabled
            ? `${wheelName(card)}: ${torque} command`
            : `${wheelName(card)}: ${torque} preview · transmission disabled`;
    });
    card.querySelector('.regen-toggle').addEventListener('click', () => {
        if (Number(slider.value) !== 0) return;
        regen[wheel] = !regen[wheel];
        renderCard(card);
        renderMasterControls();
        previewStatus.textContent = `${wheelName(card)}: regen ${regen[wheel] ? 'on (negative torque)' : 'off (drive torque)'}`;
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
        // Regen always starts off on page load; only the power limit is restored.
        if (Number.isInteger(status.power_limit)) powerSlider.value = String(status.power_limit);
        renderAll();
        if (status.enabled) {
            await postControl({ enabled: false });
            previewStatus.textContent = 'Previous transmission stopped; confirm to enable again';
        }
        if (status.error) previewStatus.textContent = status.error;
    })
    .catch(() => {});
