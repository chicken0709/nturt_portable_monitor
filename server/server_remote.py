"""
NTURT CAN Portable Monitor
===================================
This script runs on a Raspberry Pi.
It receives CAN data directly from vehicle and serves dashboard to users.
"""

import os
import can
import time
import hmac
import signal
import struct
import asyncio
import hashlib
import uvicorn
import ipaddress
from pathlib import Path
from typing import List, Dict
from packaging import version
from urllib.parse import parse_qs, urlparse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from fastapi import FastAPI, WebSocket, Request, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, RedirectResponse

from adminshell_service import handle_adminshell_terminal_websocket, handle_adminshell_websocket
from can_decoder import CANDecoder

# Configuration
SERVER_DIR = Path(__file__).resolve().parent

def env_init(name, default):
    value = os.environ.get(name)
    if value is None:
        return default
    try:
        return int(value)
    except ValueError:
        print(f"Invalid {name}={value!r}; using {default}.")
        return default

WEB_HOST = os.environ.get("NTURT_WEB_HOST", "0.0.0.0")
WEB_PORT = env_init("NTURT_WEB_PORT", 8888)  # hosting port

ADMINSHELL_USERNAME = os.environ.get("ADMINSHELL_USERNAME", "nturt")
ADMINSHELL_PASSWORD = os.environ.get("ADMINSHELL_PASSWORD", "nturt03734301")
ADMINSHELL_COOKIE_NAME = "adminshell_session"
ADMINSHELL_SESSION_MAX_AGE = 12 * 60 * 60
ADMINSHELL_SESSION_SECRET = os.environ.get(
    "ADMINSHELL_SESSION_SECRET",
    "nturacing-adminshell-session-secret",
)

# Motor test: INVCMD1-4 (0x211-0x214) on CAN0, see NTUR_EP6_261201.dbc
MOTOR_WHEELS = ("fl", "fr", "rl", "rr")
MOTOR_FRAME_IDS = {"fl": 0x211, "fr": 0x212, "rl": 0x213, "rr": 0x214}
MOTOR_MAX_TORQUE = 25.0  # Drive sliders run 0 to 25
MOTOR_MAX_REGEN = 25.0  # Provisional: regen slider runs 0 to -25
MOTOR_TORQUE_RAW_PER_UNIT = 40  # CTRL_TRQ_CMD raw value = slider value x 40 (0.8 Nm per unit at the DBC's 0.02 Nm/LSB)
MOTOR_POWER_LIMIT_MAX_KW = 30  # Power limit slider range, 0 to 30 kW
MOTOR_POWER_LIMIT_RAW_FULL_SCALE = 1000  # CTRL_POWER_LIMIT raw value: 0-30 kW mapped linearly to 0-1000

# Send RTC button: TIMESTAMP (0x100) on CAN0, see NTUR_EP6_261201.dbc.
# Sent in Taipei time so the inverter can use it as is; note that can_decoder.py reads 0x100 as UTC.
TIMESTAMP_FRAME_ID = 0x100
TIMESTAMP_EPOCH_MS = 441763200 * 1000  # 1984-01-01 00:00:00 UTC
TIMESTAMP_UTC_OFFSET_MS = 8 * 60 * 60 * 1000  # Taipei, UTC+8
INVERTER_ONLINE_S = 1.0  # The inverter must have sent a frame on CAN0 this recently
CLOCK_SYNC_MARKER = Path("/run/systemd/timesync/synchronized")  # Cleared at boot, created after an NTP sync

# FastAPI app setup
app = FastAPI()
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

@app.middleware("http")
async def revalidate_static_files(request: Request, call_next):
    # Make Chromium check for updated JS/CSS on every load instead of reusing a stale copy.
    response = await call_next(request)
    if request.url.path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-cache"
    return response

templates = Jinja2Templates(directory=str(SERVER_DIR / "templates"))
app.mount("/static", StaticFiles(directory=str(SERVER_DIR / "static")), name="static")

# WebSocket connections for web clients
web_connections: List[WebSocket] = []

# Vehicle client connections
vehicle_clients: Dict[str, dict] = {}

class RemoteCANServer:
    def __init__(self):
        # Connection status
        self.vehicle_connected = False
        self.last_data_time = None
        self.connection_timeout = 3.0  # treat as disconnected if no data for 3 seconds
        self.can_buses = {}
        self.can_last_message_time = {"can0": None, "can1": None}
        self.can_reader_tasks = []
        # One motor is tested at a time; the other three inverters are sent disabled zero-torque frames.
        self.motor_test_enabled = False
        self.motor_test_motor = MOTOR_WHEELS[0]
        self.motor_test_torque = 0.0
        self.motor_test_regen_torque = 0.0  # 0 or negative; when negative, the motor regens at this torque
        self.motor_test_power_limits = dict.fromkeys(MOTOR_WHEELS, 0)  # kW, remembered per motor
        self.motor_test_last_update = None
        self.motor_test_status = "Transmission disabled"
        self.motor_test_error = ""
        self.motor_test_lock = asyncio.Lock()
        self.motor_test_task = None
        # Send RTC check (monotonic time, so an NTP clock step does not affect it)
        self.can0_last_rx = None
        
        # Initialize CAN decoder
        self.decoder = CANDecoder()
        self.message_count = 0
        
        print("Portable CAN monitor initialized")

    def check_vehicle_connection(self):
        # check vehicle connection status
        if self.can_buses and self.last_data_time is not None:
            self.vehicle_connected = time.time() - self.last_data_time <= self.connection_timeout
        else:
            self.vehicle_connected = False
        return self.vehicle_connected

    def open_can_interfaces(self):
        for interface in ("can0", "can1"):
            try:
                can_kwargs = dict(channel=interface)
                if version.parse(can.__version__) >= version.parse('4.2.0'):
                    can_kwargs['interface'] = 'socketcan'
                else:
                    can_kwargs['bustype'] = 'socketcan' 
                self.can_buses[interface] = can.interface.Bus(**can_kwargs)
            except Exception as error:
                print(f"Could not open {interface}: {error}")
                continue

    async def read_can_interface(self, interface, bus):
        while True:
            try:
                message = await asyncio.to_thread(bus.recv, 0.5)
                if message is None:
                    continue
                if interface == "can0":
                    self.can0_last_rx = time.monotonic()
                self.decoder.decode_can_message(message)
                self.message_count += 1
                received_at = time.time()
                self.can_last_message_time[interface] = received_at
                self.last_data_time = received_at
                self.vehicle_connected = True
            except asyncio.CancelledError:
                raise
            except Exception as error:
                print(f"Error reading {interface}: {error}")
                await asyncio.sleep(0.1)

    def _reset_motor_test(self, status):
        # Caller holds motor_test_lock. The selected motor and power limits are kept so they can be reused.
        self.motor_test_enabled = False
        self.motor_test_torque = 0.0
        self.motor_test_regen_torque = 0.0
        self.motor_test_last_update = None
        self.motor_test_status = status

    def _send_disabled_motor_frames(self):
        self._send_motor_frames(None, 0.0, 0.0, 0)

    async def set_motor_test_state(self, enabled, motor=None, torque=None, regen_torque=None, power_limit=None, heartbeat=False):
        async with self.motor_test_lock:
            if not enabled:
                was_enabled = self.motor_test_enabled
                self._reset_motor_test("Transmission disabled")
                if not was_enabled:
                    return
                try:
                    if "can0" not in self.can_buses:
                        raise RuntimeError("CAN0 is unavailable; could not send zero-torque frames.")
                    await asyncio.to_thread(self._send_disabled_motor_frames)
                    self.motor_test_status = "Transmission disabled; zero torque sent with inverter disabled"
                    self.motor_test_error = ""
                except Exception as error:
                    self.motor_test_status = "Transmission disabled; zero-torque send failed"
                    self.motor_test_error = str(error)
                return

            if "can0" not in self.can_buses:
                raise RuntimeError("CAN0 is unavailable. Check the interface and CAN adapter.")
            if not self.decoder.db:
                raise RuntimeError("The motor control DBC could not be loaded.")
            if heartbeat and not self.motor_test_enabled:
                raise RuntimeError("Transmission stopped. Press Enable Transmission to start it again.")
            if motor not in MOTOR_WHEELS:
                raise ValueError(f"Motor must be one of {', '.join(w.upper() for w in MOTOR_WHEELS)}.")
            if self.motor_test_enabled and motor != self.motor_test_motor:
                raise ValueError("Stop transmission before switching to another motor.")

            if isinstance(torque, bool) or not isinstance(torque, (int, float)):
                raise ValueError(f"Torque must be a number from 0 to {MOTOR_MAX_TORQUE:g}.")
            torque = float(torque)
            if not 0 <= torque <= MOTOR_MAX_TORQUE:
                raise ValueError(f"Torque must be between 0 and {MOTOR_MAX_TORQUE:g}.")
            if isinstance(regen_torque, bool) or not isinstance(regen_torque, (int, float)):
                raise ValueError(f"Regen torque must be a number from -{MOTOR_MAX_REGEN:g} to 0.")
            regen_torque = float(regen_torque)
            if not -MOTOR_MAX_REGEN <= regen_torque <= 0:
                raise ValueError(f"Regen torque must be between -{MOTOR_MAX_REGEN:g} and 0.")
            regen_torque = regen_torque or 0.0  # normalise -0.0
            if (
                isinstance(power_limit, bool)
                or not isinstance(power_limit, (int, float))
                or power_limit != int(power_limit)
                or not 0 <= power_limit <= MOTOR_POWER_LIMIT_MAX_KW
            ):
                raise ValueError(f"Power limit must be a whole number from 0 to {MOTOR_POWER_LIMIT_MAX_KW} kW.")

            # Regen overrides drive (see _send_motor_frames); the power limit can change at any time.
            if not self.motor_test_enabled and (torque or regen_torque):
                raise ValueError("Set torque and regen to zero before enabling transmission.")

            self.motor_test_motor = motor
            self.motor_test_torque = torque
            self.motor_test_regen_torque = regen_torque
            self.motor_test_power_limits[motor] = int(power_limit)
            self.motor_test_last_update = time.monotonic()
            self.motor_test_enabled = True
            self.motor_test_status = f"Transmitting CAN0 commands to {motor.upper()}"
            self.motor_test_error = ""

    def _send_motor_frames(self, motor, torque, regen_torque, power_limit):
        # Only `motor` is enabled; every other inverter (all four when motor is None) gets a disabled zero frame.
        bus = self.can_buses["can0"]
        for wheel, frame_id in MOTOR_FRAME_IDS.items():
            enabled = wheel == motor
            regen = enabled and regen_torque < 0
            # Regen overrides drive.
            target_torque = (regen_torque if regen else torque) if enabled else 0.0
            # Signals are given as raw values (scaling=False); the other signals have a scale of 1.
            payload = self.decoder.db.encode_message(
                frame_id,
                {
                    "CTRL_ENABLE": int(enabled),
                    "CTRL_REGEN": int(regen),
                    "CTRL_FAULT_RESET": 0,
                    "CTRL_TRQ_CMD": round(target_torque * MOTOR_TORQUE_RAW_PER_UNIT),
                    "CTRL_POWER_LIMIT": round(power_limit * MOTOR_POWER_LIMIT_RAW_FULL_SCALE / MOTOR_POWER_LIMIT_MAX_KW) if enabled else 0,
                },
                scaling=False,
                strict=False,
            )
            bus.send(can.Message(arbitration_id=frame_id, data=payload, is_extended_id=False))

    async def motor_test_transmit_loop(self):
        period = 0.01  # INVCMD frames are documented as 10 ms in the DBC.
        while True:
            await asyncio.sleep(period)
            async with self.motor_test_lock:
                if not self.motor_test_enabled:
                    continue
                heartbeat_age = time.monotonic() - (self.motor_test_last_update or 0)
                if heartbeat_age > 0.5:
                    self._reset_motor_test("Transmission stopped; control page disconnected")
                    try:
                        await asyncio.to_thread(self._send_disabled_motor_frames)
                        self.motor_test_error = ""
                    except Exception as error:
                        self.motor_test_error = str(error)
                    continue
                try:
                    await asyncio.to_thread(
                        self._send_motor_frames,
                        self.motor_test_motor,
                        self.motor_test_torque,
                        self.motor_test_regen_torque,
                        self.motor_test_power_limits[self.motor_test_motor],
                    )
                except Exception as error:
                    self._reset_motor_test("Transmission stopped after a CAN error")
                    self.motor_test_error = str(error)
                    try:
                        await asyncio.to_thread(self._send_disabled_motor_frames)
                    except Exception:
                        pass

    async def send_rtc(self):
        # Check that the time is valid and the inverter is online, then send one TIMESTAMP frame.
        if "can0" not in self.can_buses:
            raise RuntimeError("CAN0 is unavailable. Check the interface and CAN adapter.")
        if not CLOCK_SYNC_MARKER.exists():
            raise RuntimeError("The Pi's clock has not synced since boot. Connect it to the internet and try again.")
        # With no inverter to acknowledge it, the frame would keep retrying and arrive later with an old time.
        if self.can0_last_rx is None or time.monotonic() - self.can0_last_rx > INVERTER_ONLINE_S:
            raise RuntimeError("No inverter is responding on CAN0. Check its power and wiring.")
        return await asyncio.to_thread(self._send_timestamp_frame)

    def _send_timestamp_frame(self):
        now_ms = time.time_ns() // 1_000_000
        days, ms = divmod(now_ms + TIMESTAMP_UTC_OFFSET_MS - TIMESTAMP_EPOCH_MS, 86_400_000)
        payload = struct.pack("<IH", ms, days)
        self.can_buses["can0"].send(
            can.Message(arbitration_id=TIMESTAMP_FRAME_ID, data=payload, is_extended_id=False)
        )
        return now_ms

    def close_can_interfaces(self):
        for task in self.can_reader_tasks:
            task.cancel()
        for bus in self.can_buses.values():
            bus.shutdown()
        self.can_reader_tasks.clear()
        self.can_buses.clear()
    
    def get_broadcast_data(self):
        # prepare data for broadcasting to web clients
        return self.decoder.get_broadcast_data(vehicle_clients, self.message_count, self.vehicle_connected, self.last_data_time)

    async def broadcast_to_web_clients(self, data):
        # broadcast data to all web clients
        if not web_connections: return
        
        # send data and remove disconnected clients
        disconnected = []
        for websocket in web_connections:
            try:
                await websocket.send_json(data)
            except:
                disconnected.append(websocket)

        for ws in disconnected:
            if ws in web_connections:
                web_connections.remove(ws)
    
    async def broadcaster_loop(self):
        # broadcast data to web clients periodically
        while True:
            if web_connections:
                self.check_vehicle_connection()
                await self.broadcast_to_web_clients(self.get_broadcast_data())
            await asyncio.sleep(0.05)  # 20 FPS

# Global server instance
can_server = None

def _adminshell_signature(username: str, issued_at: int) -> str:
    message = f"{username}:{issued_at}".encode("utf-8")
    secret = ADMINSHELL_SESSION_SECRET.encode("utf-8")
    return hmac.new(secret, message, hashlib.sha256).hexdigest()

def _make_adminshell_session(username: str) -> str:
    issued_at = int(time.time())
    signature = _adminshell_signature(username, issued_at)
    return f"{username}:{issued_at}:{signature}"

def _verify_adminshell_session(token: str | None) -> bool:
    if not token:
        return False
    try:
        username, issued_text, signature = token.split(":", 2)
        issued_at = int(issued_text)
    except (ValueError, TypeError):
        return False
    if username != ADMINSHELL_USERNAME:
        return False
    if time.time() - issued_at > ADMINSHELL_SESSION_MAX_AGE:
        return False
    expected = _adminshell_signature(username, issued_at)
    return hmac.compare_digest(signature, expected)

def _adminshell_redirect(request: Request) -> RedirectResponse:
    next_path = request.url.path
    return RedirectResponse(f"/adminshell/login?next={next_path}", status_code=303)

def _safe_adminshell_next(raw_next: str | None) -> str:
    next_path = str(raw_next or "/adminshell")
    if not next_path.startswith("/") or next_path.startswith("//"):
        return "/adminshell"
    if not next_path.startswith("/adminshell"):
        return "/adminshell"
    return next_path

async def _read_urlencoded_form(request: Request) -> dict[str, str]:
    body = (await request.body()).decode("utf-8", errors="replace")
    parsed = parse_qs(body, keep_blank_values=True)
    return {key: values[0] if values else "" for key, values in parsed.items()}

def _is_adminshell_request_authenticated(request: Request) -> bool:
    return _verify_adminshell_session(request.cookies.get(ADMINSHELL_COOKIE_NAME))

def _is_adminshell_websocket_authenticated(websocket: WebSocket) -> bool:
    return _verify_adminshell_session(websocket.cookies.get(ADMINSHELL_COOKIE_NAME))

def _is_local_motor_control_request(request: Request) -> bool:
    client_host = request.client.host if request.client else ""
    try:
        if not ipaddress.ip_address(client_host).is_loopback:
            return False
        origin = urlparse(request.headers.get("origin", ""))
        origin_host = (origin.hostname or "").lower()
        origin_port = origin.port or (443 if origin.scheme == "https" else 80)
        return (
            origin.scheme in {"http", "https"}
            and origin_host in {"localhost", "127.0.0.1", "::1"}
            and origin_port == WEB_PORT
        )
    except ValueError:
        return False

# FastAPI Routes
@app.get("/", response_class=HTMLResponse)
async def main_navigation(request: Request):
    return templates.TemplateResponse(request, "main_navigation.html", {"request": request})

@app.get("/racing", response_class=HTMLResponse)
async def racing_dashboard(request: Request):
    return templates.TemplateResponse(request, "racing_dashboard.html", {"request": request})

@app.get("/AMS", response_class=HTMLResponse)
async def ams_dashboard(request: Request):
    return templates.TemplateResponse(request, "battery_dashboard.html", {"request": request})

@app.get("/TQ", response_class=HTMLResponse)
async def tq_dashboard(request: Request):
    return templates.TemplateResponse(request, "torque_dashboard.html", {"request": request})

@app.get("/motor-test", response_class=HTMLResponse)
async def motor_test(request: Request):
    return templates.TemplateResponse(request, "motor_test.html", {"request": request})

@app.get("/dashboard", response_class=HTMLResponse)
async def chart_dashboard(request: Request):
    return templates.TemplateResponse(request, "dynamic_dashboard.html", {"request": request})

@app.get("/IMU", response_class=HTMLResponse)
async def imu_dashboard(request: Request):
    return templates.TemplateResponse(request, "IMU_dashboard.html", {"request": request})

@app.get("/xsens", response_class=HTMLResponse)
async def xsens_dashboard(request: Request):
    return templates.TemplateResponse(request, "xsens_dashboard.html", {"request": request})

@app.get("/adminshell/login", response_class=HTMLResponse)
async def adminshell_login(request: Request):
    next_path = _safe_adminshell_next(request.query_params.get("next"))
    if _is_adminshell_request_authenticated(request):
        return RedirectResponse(next_path, status_code=303)
    return templates.TemplateResponse(
        request,
        "adminshell_login.html",
        {
            "request": request,
            "next_path": next_path,
            "tool_title": "Admin Shell",
            "error": "",
        },
    )

@app.post("/adminshell/login", response_class=HTMLResponse)
async def adminshell_login_submit(request: Request):
    form = await _read_urlencoded_form(request)
    username = form.get("username", "")
    password = form.get("password", "")
    next_path = _safe_adminshell_next(form.get("next"))
    if hmac.compare_digest(username, ADMINSHELL_USERNAME) and hmac.compare_digest(password, ADMINSHELL_PASSWORD):
        response = RedirectResponse(next_path, status_code=303)
        response.set_cookie(
            ADMINSHELL_COOKIE_NAME,
            _make_adminshell_session(username),
            max_age=ADMINSHELL_SESSION_MAX_AGE,
            httponly=True,
            samesite="lax",
            secure=request.url.scheme == "https",
        )
        return response
    return templates.TemplateResponse(
        request,
        "adminshell_login.html",
        {
            "request": request,
            "next_path": next_path,
            "tool_title": "Admin Shell",
            "error": "Invalid username or password.",
        },
        status_code=401,
    )

@app.get("/adminshell/logout")
async def adminshell_logout():
    response = RedirectResponse("/adminshell/login", status_code=303)
    response.delete_cookie(ADMINSHELL_COOKIE_NAME)
    return response

@app.get("/adminshell", response_class=HTMLResponse)
async def adminshell(request: Request):
    if not _is_adminshell_request_authenticated(request):
        return _adminshell_redirect(request)
    return templates.TemplateResponse(request, "adminshell.html", {"request": request})

@app.get('/api/data')
async def get_data():
    if can_server:
        return can_server.get_broadcast_data()
    else:
        return {'error': 'CAN server not initialized'}

@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket):
    # handle WebSocket connection from web client
    await websocket.accept()
    web_connections.append(websocket)
    print('Web client connected')
    
    # Push data once when connected
    if can_server:
        can_server.check_vehicle_connection()
        await can_server.broadcast_to_web_clients(can_server.get_broadcast_data())
    
    try:
        while True:
            await websocket.receive_text()
    except Exception as e:
        print('Web client disconnected', e)
    finally:
        if websocket in web_connections:
            web_connections.remove(websocket)

@app.websocket("/ws/adminshell")
async def adminshell_websocket(websocket: WebSocket):
    if not _is_adminshell_websocket_authenticated(websocket):
        await websocket.close(code=1008)
        return
    await handle_adminshell_websocket(websocket)

@app.websocket("/ws/adminshell/terminal")
async def adminshell_terminal_websocket(websocket: WebSocket):
    if not _is_adminshell_websocket_authenticated(websocket):
        await websocket.close(code=1008)
        return
    await handle_adminshell_terminal_websocket(websocket)

@app.get('/api/status')
async def get_status():
    # get server status
    now = time.time()
    can_interfaces = {}
    for interface in ("can0", "can1"):
        last_message_time = (
            can_server.can_last_message_time.get(interface)
            if can_server else None
        )
        age = now - last_message_time if last_message_time is not None else None
        available = bool(can_server and interface in can_server.can_buses)
        can_interfaces[interface] = {
            'available': available,
            'working': available and age is not None and age <= can_server.connection_timeout,
            'status': (
                'receiving' if available and age is not None and age <= can_server.connection_timeout
                else 'no_recent_data' if available
                else 'unavailable'
            ),
            'last_message_age_seconds': round(age, 2) if age is not None else None,
        }
    return {
        'web_clients': len(web_connections),
        'message_count': can_server.message_count if can_server else 0,
        'can_interfaces': can_interfaces,
    }

def _motor_test_snapshot():
    return {
        "enabled": can_server.motor_test_enabled,
        "motor": can_server.motor_test_motor,
        "torque": can_server.motor_test_torque,
        "regen_torque": can_server.motor_test_regen_torque,
        "power_limits": can_server.motor_test_power_limits,
        "status": can_server.motor_test_status,
        "error": can_server.motor_test_error,
    }

@app.get('/api/motor-test/status')
async def get_motor_test_status():
    if not can_server:
        return {"enabled": False, "status": "CAN server not initialized", "error": ""}
    return _motor_test_snapshot()

@app.post('/api/motor-test/control')
async def motor_test_control(request: Request):
    if not _is_local_motor_control_request(request):
        raise HTTPException(status_code=403, detail="Motor control is only available from the Pi's local app.")
    if not can_server:
        raise HTTPException(status_code=503, detail="CAN server is not initialized.")
    try:
        payload = await request.json()
        if not isinstance(payload, dict):
            raise ValueError("A JSON object is required.")
        enabled = payload.get("enabled") is True
        if enabled:
            await can_server.set_motor_test_state(
                True,
                motor=payload.get("motor"),
                torque=payload.get("torque"),
                regen_torque=payload.get("regen_torque"),
                power_limit=payload.get("power_limit"),
                heartbeat=payload.get("heartbeat") is True,
            )
        else:
            await can_server.set_motor_test_state(False)
    except (ValueError, RuntimeError) as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    return _motor_test_snapshot()

@app.post('/api/motor-test/send-rtc')
async def motor_test_send_rtc(request: Request):
    if not _is_local_motor_control_request(request):
        raise HTTPException(status_code=403, detail="Sending RTC is only available from the Pi's local app.")
    if not can_server:
        raise HTTPException(status_code=503, detail="CAN server is not initialized.")
    try:
        sent_ms = await can_server.send_rtc()
    except (RuntimeError, OSError, can.CanError) as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    return {"sent_ms": sent_ms}

@app.post('/api/app/exit')
async def exit_app(request: Request):
    client_host = request.client.host if request.client else ""
    try:
        is_local_request = ipaddress.ip_address(client_host).is_loopback
        launcher_pid = int(os.environ.get("NTURT_LAUNCHER_PID", ""))
    except (ValueError, TypeError):
        is_local_request = False
        launcher_pid = 0

    if not is_local_request:
        return {"error": "App exit is only available from this device."}
    if launcher_pid <= 0 or os.getppid() != launcher_pid:
        return {"error": "The app was not started by its desktop launcher."}

    # Let the HTTP response reach the browser before the launcher closes it.
    asyncio.get_running_loop().call_later(0.5, os.kill, launcher_pid, signal.SIGTERM)
    return {"status": "closing"}
    
async def start_vehicle_data_server():
    # start vehicle data server
    global can_server
    can_server = RemoteCANServer()
    can_server.open_can_interfaces()
    can_server.can_reader_tasks = [
        asyncio.create_task(can_server.read_can_interface(interface, bus))
        for interface, bus in can_server.can_buses.items()
    ]
    can_server.motor_test_task = asyncio.create_task(can_server.motor_test_transmit_loop())
    
    # start broadcaster loop
    broadcaster_task = asyncio.create_task(can_server.broadcaster_loop())
    await broadcaster_task

@app.on_event("startup")
async def startup_event():
    # app startup
    asyncio.create_task(start_vehicle_data_server())

@app.on_event("shutdown")
async def shutdown_event():
    if can_server:
        await can_server.set_motor_test_state(False)
        if can_server.motor_test_task:
            can_server.motor_test_task.cancel()
            await asyncio.gather(can_server.motor_test_task, return_exceptions=True)
        can_server.close_can_interfaces()

if __name__ == '__main__':
    print("=" * 70)
    print("NTURT Portable CAN Monitor")
    print("=" * 70)
    print(f"Dashboard: http://{WEB_HOST}:{WEB_PORT}")
    print("Press Ctrl+C to stop the monitor.")
    print("=" * 70)
    
    uvicorn.run(app, host=WEB_HOST, port=WEB_PORT)
