"""Telecomando Fire TV via ADB over TCP/IP.

- Una shell ADB persistente per ogni TV: ogni tasto è una riga scritta su una pipe,
  senza avviare un nuovo processo adb a ogni click.
- Le richieste HTTP rispondono subito (202); un worker per TV consuma la coda.
- Stato (device / unauthorized / offline / disconnected) aggiornato ogni 2 s.
- Riconnessione automatica quando la TV è offline o non connessa.
"""
import json
import mimetypes
import os
import queue
import re
import subprocess
import threading
import time
import unicodedata

from flask import Flask, abort, jsonify, request, send_from_directory

BASE = os.path.dirname(os.path.abspath(__file__))
ADB = os.environ.get("ADB_BIN", "adb")
APPS_FILE = os.environ.get("APPS_FILE", "/config/apps.json")

mimetypes.add_type("application/manifest+json", ".webmanifest")
app = Flask(__name__, static_folder=os.path.join(BASE, "static"), static_url_path="/static")

KEYS = {
    "UP": 19, "DOWN": 20, "LEFT": 21, "RIGHT": 22, "OK": 23,
    "BACK": 4, "HOME": 3, "MENU": 82,
    "PLAY_PAUSE": 85, "REWIND": 89, "FORWARD": 90,
    "VOL_UP": 24, "VOL_DOWN": 25, "MUTE": 164,
    "SLEEP": 223, "WAKEUP": 224,
    "ENTER": 66, "DEL": 67, "SEARCH": 84,
}
for _n in range(10):
    KEYS[f"NUM_{_n}"] = 7 + _n  # KEYCODE_0 = 7


def adb(*args, timeout=6):
    try:
        p = subprocess.run([ADB, *args], capture_output=True, text=True, timeout=timeout)
        return (p.stdout + p.stderr).strip()
    except subprocess.TimeoutExpired:
        return "timeout"
    except FileNotFoundError:
        return "adb non trovato"


class TV:
    def __init__(self, idx, name, ip, port):
        self.id = f"tv{idx}"
        self.name = name
        self.ip = ip
        self.port = port
        self.serial = f"{ip}:{port}"
        self.state = "disconnected"
        self.q = queue.Queue(maxsize=64)
        self.proc = None
        self.last_try = 0.0
        self._connect_lock = threading.Lock()
        threading.Thread(target=self._worker, daemon=True).start()
        threading.Thread(target=self._auto_reconnect, daemon=True).start()

    # --- shell persistente -------------------------------------------------
    def _shell(self):
        if self.proc and self.proc.poll() is None:
            return self.proc
        self.proc = subprocess.Popen(
            [ADB, "-s", self.serial, "shell"],
            stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            text=True, bufsize=1,
        )
        return self.proc

    def kill_shell(self):
        p, self.proc = self.proc, None
        if p and p.poll() is None:
            try:
                p.kill()
            except OSError:
                pass

    def _worker(self):
        while True:
            cmd = self.q.get()
            if self.state != "device":
                continue  # scarta comandi vecchi: non devono ripartire alla riconnessione
            for _ in range(2):
                try:
                    p = self._shell()
                    p.stdin.write(cmd + "\n")
                    p.stdin.flush()
                    break
                except (BrokenPipeError, OSError, ValueError):
                    self.kill_shell()

    def send(self, cmd):
        try:
            self.q.put_nowait(cmd)
            return True
        except queue.Full:
            return False

    # --- connessione -------------------------------------------------------
    def connect(self, reset=False):
        if not self._connect_lock.acquire(blocking=False):
            return "connessione già in corso"
        try:
            self.last_try = time.time()
            if reset or self.state == "offline":
                adb("disconnect", self.serial, timeout=3)
            out = adb("connect", self.serial, timeout=10)
            time.sleep(0.4)
            refresh_states()
            return out
        finally:
            self._connect_lock.release()

    def _auto_reconnect(self):
        while True:
            time.sleep(3)
            if self.state in ("disconnected", "offline") and time.time() - self.last_try >= 10:
                self.connect()


def load_tvs():
    tvs = {}
    for i in range(1, 9):
        ip = os.environ.get(f"TV{i}_IP", "").strip()
        if not ip:
            continue
        name = os.environ.get(f"TV{i}_NAME", f"Fire TV {i}").strip()
        port = int(os.environ.get(f"TV{i}_PORT", "5555"))
        tv = TV(i, name, ip, port)
        tvs[tv.id] = tv
    return tvs


TVS = load_tvs()


def refresh_states():
    out = adb("devices", timeout=4)
    found = {}
    for line in out.splitlines():
        if "\t" in line:
            serial, st = line.split("\t", 1)
            found[serial.strip()] = st.strip()
    for tv in TVS.values():
        s = found.get(tv.serial)
        if s in ("device", "unauthorized"):
            tv.state = s
        elif s:
            tv.state = "offline"
        else:
            tv.state = "disconnected"
        if tv.state != "device":
            tv.kill_shell()


def _boot():
    adb("start-server", timeout=20)
    refresh_states()
    for tv in TVS.values():
        threading.Thread(target=tv.connect, daemon=True).start()
    while True:
        time.sleep(2)
        refresh_states()


threading.Thread(target=_boot, daemon=True).start()


# --- utilità ---------------------------------------------------------------
def load_apps():
    path = APPS_FILE if os.path.isfile(APPS_FILE) else os.path.join(BASE, "apps.default.json")
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return []


def shell_quote(s):
    return "'" + s.replace("'", "'\\''") + "'"


def prepare_text(t):
    # `input text` non gestisce l'unicode: accenti -> lettere base, il resto viene scartato
    t = unicodedata.normalize("NFKD", t).encode("ascii", "ignore").decode()
    t = t.replace("\r", "").replace("\n", " ")[:200]
    return shell_quote(t.replace(" ", "%s"))


def get_tv(tid):
    tv = TVS.get(tid)
    if not tv:
        abort(404)
    return tv


def dispatch(tv, cmd):
    if tv.state != "device":
        return jsonify(ok=False, state=tv.state), 409
    if not tv.send(cmd):
        return jsonify(ok=False, error="coda piena"), 429
    return jsonify(ok=True), 202


# --- API -------------------------------------------------------------------
@app.get("/api/config")
def api_config():
    return jsonify(
        tvs=[{"id": t.id, "name": t.name, "ip": t.ip} for t in TVS.values()],
        apps=load_apps(),
    )


@app.get("/api/status")
def api_status():
    return jsonify({t.id: {"state": t.state} for t in TVS.values()})


@app.post("/api/tv/<tid>/key")
def api_key(tid):
    tv = get_tv(tid)
    key = (request.get_json(silent=True) or {}).get("key", "")
    if key == "SETTINGS":
        cmd = "am start -a android.settings.SETTINGS >/dev/null 2>&1"
    elif key in KEYS:
        cmd = f"input keyevent {KEYS[key]}"
    else:
        return jsonify(ok=False, error="tasto sconosciuto"), 400
    return dispatch(tv, cmd)


@app.post("/api/tv/<tid>/text")
def api_text(tid):
    tv = get_tv(tid)
    text = (request.get_json(silent=True) or {}).get("text", "")
    if not isinstance(text, str) or not text:
        return jsonify(ok=False, error="testo vuoto"), 400
    return dispatch(tv, f"input text {prepare_text(text)}")


@app.post("/api/tv/<tid>/app")
def api_app(tid):
    tv = get_tv(tid)
    app_id = (request.get_json(silent=True) or {}).get("id", "")
    entry = next((a for a in load_apps() if a.get("id") == app_id), None)
    if not entry:
        return jsonify(ok=False, error="app sconosciuta"), 404
    pkg = str(entry.get("package", ""))
    act = str(entry.get("activity", ""))
    if not re.fullmatch(r"[A-Za-z0-9_.]+", pkg) or (act and not re.fullmatch(r"[A-Za-z0-9_.$/]+", act)):
        return jsonify(ok=False, error="pacchetto non valido"), 400
    if act:
        cmd = f"am start -n {pkg}/{act} >/dev/null 2>&1"
    else:
        cmd = f"monkey -p {pkg} -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1"
    return dispatch(tv, cmd)


@app.post("/api/tv/<tid>/connect")
def api_connect(tid):
    tv = get_tv(tid)
    reset = bool((request.get_json(silent=True) or {}).get("reset", True))
    out = tv.connect(reset=reset)
    return jsonify(ok=True, output=out, state=tv.state)


@app.get("/")
def index():
    return send_from_directory(app.static_folder, "index.html")


@app.after_request
def no_cache(resp):
    if not request.path.startswith("/api/"):
        resp.headers["Cache-Control"] = "no-cache"
    return resp
