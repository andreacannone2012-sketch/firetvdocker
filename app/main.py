"""Telecomando Fire TV via ADB over TCP/IP.

Velocità:
- "Modalità veloce": sulla TV parte un server `monkey --port 1080` (JVM già avviata),
  raggiunto con `adb forward`. Un tasto è una riga su un socket: pochi millisecondi,
  invece di avviare ogni volta `input keyevent` (qualche centinaio di ms su una Fire TV).
- Se la modalità veloce non è disponibile si ricade su una shell ADB persistente,
  unendo in un solo comando i tasti arrivati insieme (niente coda che si accumula).
Stato (device / unauthorized / offline / disconnected) aggiornato ogni 2 s, con riconnessione automatica.
"""
import json
import mimetypes
import os
import queue
import re
import socket
import subprocess
import threading
import time
import unicodedata

from flask import Flask, Response, abort, jsonify, request, send_file, send_from_directory

BASE = os.path.dirname(os.path.abspath(__file__))
ADB = os.environ.get("ADB_BIN", "adb")
APPS_FILE = os.environ.get("APPS_FILE", "/config/apps.json")
CONFIG_DIR = os.path.dirname(APPS_FILE) or "."
SETTINGS_FILE = os.path.join(CONFIG_DIR, "settings.json")
ICONS_DIR = os.path.join(CONFIG_DIR, "icons")
FAST_PORT_BASE = int(os.environ.get("FAST_PORT_BASE", "15000"))
HIDE_IDS = {"tools", "keyboard", "numpad", "media", "volume", "sleep", "apps"}
APK_DIR = os.environ.get("APK_TMP", "/tmp/apk-upload")
MAX_APK = int(os.environ.get("MAX_APK_MB", "600")) * 1024 * 1024

mimetypes.add_type("application/manifest+json", ".webmanifest")
app = Flask(__name__, static_folder=os.path.join(BASE, "static"), static_url_path="/static")
app.config["MAX_CONTENT_LENGTH"] = MAX_APK + 1024 * 1024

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


# --- file di configurazione ---------------------------------------------------
def read_json(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def write_json(path, data):
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def tv_settings(tv_id):
    s = read_json(SETTINGS_FILE, {}).get("tvs", {}).get(tv_id, {})
    return {"hide": [h for h in s.get("hide", []) if h in HIDE_IDS], "fast": bool(s.get("fast", True))}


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
        self.fast_enabled = tv_settings(self.id)["fast"]
        self.fport = FAST_PORT_BASE + idx
        self.multi = False          # `input keyevent A B C` supportato (Android 8+)
        self.sock = None            # socket del server monkey (modalità veloce)
        self.rf = None
        self.q = queue.Queue(maxsize=128)
        self.proc = None
        self.last_try = 0.0
        self.install = {"state": "idle"}   # idle / uploading / installing / done / error
        self._shot_lock = threading.Lock()
        self._sh_lock = threading.Lock()
        self._prep_lock = threading.Lock()
        self._connect_lock = threading.Lock()
        threading.Thread(target=self._worker, daemon=True).start()
        threading.Thread(target=self._auto_reconnect, daemon=True).start()

    # --- shell persistente (percorso standard) -----------------------------------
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

    def sh(self, cmd):
        with self._sh_lock:
            for _ in range(2):
                try:
                    p = self._shell()
                    p.stdin.write(cmd + "\n")
                    p.stdin.flush()
                    return True
                except (BrokenPipeError, OSError, ValueError):
                    self.kill_shell()
        return False

    # --- modalità veloce (monkey) -----------------------------------------------
    def drop_fast(self):
        s, self.sock, self.rf = self.sock, None, None
        if s:
            try:
                s.close()
            except OSError:
                pass

    def prepare(self):
        """Rileva la versione di Android e avvia il server monkey. Gira in un thread."""
        if not self._prep_lock.acquire(blocking=False):
            return
        try:
            out = adb("-s", self.serial, "shell", "getprop ro.build.version.sdk", timeout=6)
            try:
                self.multi = int(out.strip().splitlines()[-1]) >= 26
            except (ValueError, IndexError):
                self.multi = False
            if not self.fast_enabled or self.sock:
                return
            adb("-s", self.serial, "forward", f"tcp:{self.fport}", "tcp:1080", timeout=6)
            for _ in range(3):
                if self.state != "device":
                    return
                self.sh("nohup monkey --port 1080 >/dev/null 2>&1 </dev/null &")
                time.sleep(1.3)
                try:
                    s = socket.create_connection(("127.0.0.1", self.fport), timeout=2)
                    s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                    s.settimeout(1.5)
                    rf = s.makefile("rb")
                    s.sendall(b"sleep 1\n")
                    if rf.readline().strip().startswith(b"OK"):
                        self.sock, self.rf = s, rf
                        return
                    s.close()
                except OSError:
                    pass
                time.sleep(0.5)
        finally:
            self._prep_lock.release()

    def set_fast(self, flag):
        self.fast_enabled = flag
        if not flag:
            self.drop_fast()
        elif self.state == "device" and not self.sock:
            threading.Thread(target=self.prepare, daemon=True).start()

    def on_state(self, prev, new):
        if new == "device" and prev != "device":
            threading.Thread(target=self.prepare, daemon=True).start()
        elif new != "device":
            self.drop_fast()

    @property
    def mode(self):
        return "fast" if self.sock else "standard"

    # --- invio comandi -------------------------------------------------------------
    def send(self, kind, val):
        try:
            self.q.put_nowait((kind, val))
            return True
        except queue.Full:
            return False

    def _worker(self):
        while True:
            batch = [self.q.get()]
            while True:  # raccoglie quello che è già in coda: niente backlog
                try:
                    batch.append(self.q.get_nowait())
                except queue.Empty:
                    break
            if self.state != "device":
                continue
            i = 0
            while i < len(batch):
                kind, val = batch[i]
                if kind == "key":
                    keys = []
                    while i < len(batch) and batch[i][0] == "key":
                        keys.append(batch[i][1])
                        i += 1
                    self._send_keys(keys[-8:])
                else:
                    self.sh(val)
                    i += 1

    def _send_keys(self, keys):
        if self.sock:
            try:
                self.sock.sendall("".join(f"press {k}\n" for k in keys).encode())
                for _ in keys:
                    if not self.rf.readline():
                        raise OSError("socket chiuso")
                return
            except OSError:
                self.drop_fast()
                if self.fast_enabled:
                    threading.Thread(target=self.prepare, daemon=True).start()
        if self.multi:
            self.sh("input keyevent " + " ".join(str(k) for k in keys))
        else:
            self.sh("; ".join(f"input keyevent {k}" for k in keys))

    # --- connessione ---------------------------------------------------------------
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
        prev = tv.state
        if s in ("device", "unauthorized"):
            tv.state = s
        elif s:
            tv.state = "offline"
        else:
            tv.state = "disconnected"
        if tv.state != "device":
            tv.kill_shell()
        if tv.state != prev:
            tv.on_state(prev, tv.state)


def _boot():
    try:  # file APK rimasti da un riavvio interrotto
        for fn in os.listdir(APK_DIR):
            os.remove(os.path.join(APK_DIR, fn))
    except OSError:
        pass
    adb("start-server", timeout=20)
    refresh_states()
    for tv in TVS.values():
        threading.Thread(target=tv.connect, daemon=True).start()
    while True:
        time.sleep(2)
        refresh_states()


threading.Thread(target=_boot, daemon=True).start()


# --- app e icone --------------------------------------------------------------------
ID_RE = re.compile(r"[a-z0-9_-]{1,32}")
PKG_RE = re.compile(r"[A-Za-z0-9_.]+")
ACT_RE = re.compile(r"[A-Za-z0-9_.$/]+")
COLOR_RE = re.compile(r"#[0-9a-fA-F]{6}")
ICON_EXT = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp"}
ICON_MAGIC = {"png": b"\x89PNG", "jpg": b"\xff\xd8", "webp": b"RIFF"}


def raw_apps():
    if os.path.isfile(APPS_FILE):
        data = read_json(APPS_FILE, None)
        if isinstance(data, list):
            return data
    return read_json(os.path.join(BASE, "apps.default.json"), [])


def icon_path(aid):
    for ext in ("png", "jpg", "webp"):
        p = os.path.join(ICONS_DIR, f"{aid}.{ext}")
        if os.path.isfile(p):
            return p
    return None


def remove_icons(aid):
    for ext in ("png", "jpg", "webp"):
        try:
            os.remove(os.path.join(ICONS_DIR, f"{aid}.{ext}"))
        except OSError:
            pass


def load_apps():
    out = []
    for a in raw_apps():
        a = dict(a)
        p = icon_path(str(a.get("id", ""))) if ID_RE.fullmatch(str(a.get("id", ""))) else None
        if p:
            a["icon"] = f"/api/icons/{a['id']}?v={int(os.path.getmtime(p))}"
        out.append(a)
    return out


def clean_app(a):
    if not isinstance(a, dict):
        return None
    aid, name = str(a.get("id", "")), str(a.get("name", "")).strip()[:24]
    pkg, act = str(a.get("package", "")).strip(), str(a.get("activity", "")).strip()
    if not (ID_RE.fullmatch(aid) and name and PKG_RE.fullmatch(pkg)):
        return None
    if act and not ACT_RE.fullmatch(act):
        return None
    color = str(a.get("color", "#3a3a3a"))
    out = {"id": aid, "name": name, "package": pkg,
           "color": color if COLOR_RE.fullmatch(color) else "#3a3a3a",
           "fit": "cover" if a.get("fit") == "cover" else "contain"}
    if act:
        out["activity"] = act
    if a.get("label"):
        out["label"] = str(a["label"])[:3]
    return out


# --- utilità -------------------------------------------------------------------------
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


def dispatch(tv, kind, val):
    if tv.state != "device":
        return jsonify(ok=False, state=tv.state), 409
    if not tv.send(kind, val):
        return jsonify(ok=False, error="coda piena"), 429
    return jsonify(ok=True), 202


# --- API -----------------------------------------------------------------------------
@app.get("/api/config")
def api_config():
    tvs = []
    for t in TVS.values():
        s = tv_settings(t.id)
        tvs.append({"id": t.id, "name": t.name, "ip": t.ip, "hide": s["hide"], "fast": s["fast"]})
    return jsonify(tvs=tvs, apps=load_apps())


@app.get("/api/status")
def api_status():
    return jsonify({t.id: {"state": t.state, "mode": t.mode, "fast_enabled": t.fast_enabled}
                    for t in TVS.values()})


@app.put("/api/tv/<tid>/settings")
def api_settings(tid):
    tv = get_tv(tid)
    d = request.get_json(silent=True) or {}
    hide = [h for h in d.get("hide", []) if h in HIDE_IDS]
    fast = bool(d.get("fast", True))
    data = read_json(SETTINGS_FILE, {})
    data.setdefault("tvs", {})[tv.id] = {"hide": hide, "fast": fast}
    try:
        write_json(SETTINGS_FILE, data)
    except OSError:
        return jsonify(ok=False, error="Salvataggio non riuscito: controlla il volume /config"), 500
    tv.set_fast(fast)
    return jsonify(ok=True)


@app.post("/api/tv/<tid>/key")
def api_key(tid):
    tv = get_tv(tid)
    key = (request.get_json(silent=True) or {}).get("key", "")
    if key == "SETTINGS":
        return dispatch(tv, "sh", "am start -a android.settings.SETTINGS >/dev/null 2>&1")
    if key in KEYS:
        return dispatch(tv, "key", KEYS[key])
    return jsonify(ok=False, error="tasto sconosciuto"), 400


@app.post("/api/tv/<tid>/text")
def api_text(tid):
    tv = get_tv(tid)
    text = (request.get_json(silent=True) or {}).get("text", "")
    if not isinstance(text, str) or not text:
        return jsonify(ok=False, error="testo vuoto"), 400
    return dispatch(tv, "sh", f"input text {prepare_text(text)}")


@app.post("/api/tv/<tid>/app")
def api_app(tid):
    tv = get_tv(tid)
    app_id = (request.get_json(silent=True) or {}).get("id", "")
    entry = next((a for a in raw_apps() if a.get("id") == app_id), None)
    if not entry:
        return jsonify(ok=False, error="app sconosciuta"), 404
    pkg, act = str(entry.get("package", "")), str(entry.get("activity", ""))
    if not PKG_RE.fullmatch(pkg) or (act and not ACT_RE.fullmatch(act)):
        return jsonify(ok=False, error="pacchetto non valido"), 400
    if act:
        cmd = f"am start -n {pkg}/{act} >/dev/null 2>&1"
    else:
        cmd = f"monkey -p {pkg} -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1"
    return dispatch(tv, "sh", cmd)


@app.get("/api/tv/<tid>/packages")
def api_packages(tid):
    tv = get_tv(tid)
    if tv.state != "device":
        return jsonify(ok=False, state=tv.state), 409
    out = adb("-s", tv.serial, "shell", "pm list packages", timeout=8)
    pk = sorted(l.split(":", 1)[1].strip() for l in out.splitlines() if l.startswith("package:"))
    return jsonify(ok=True, packages=pk)


@app.post("/api/tv/<tid>/connect")
def api_connect(tid):
    tv = get_tv(tid)
    reset = bool((request.get_json(silent=True) or {}).get("reset", True))
    out = tv.connect(reset=reset)
    return jsonify(ok=True, output=out, state=tv.state)


@app.put("/api/apps")
def api_apps_put():
    data = request.get_json(silent=True)
    if not isinstance(data, list):
        return jsonify(ok=False, error="elenco non valido"), 400
    clean, seen = [], set()
    for a in data[:40]:
        c = clean_app(a)
        if c and c["id"] not in seen:
            seen.add(c["id"])
            clean.append(c)
    try:
        write_json(APPS_FILE, clean)
    except OSError:
        return jsonify(ok=False, error="Salvataggio non riuscito: controlla il volume /config"), 500
    # elimina le icone delle app rimosse
    try:
        for fn in os.listdir(ICONS_DIR):
            if fn.rsplit(".", 1)[0] not in seen:
                os.remove(os.path.join(ICONS_DIR, fn))
    except OSError:
        pass
    return jsonify(ok=True)


@app.post("/api/apps/<aid>/icon")
def api_icon_post(aid):
    if not ID_RE.fullmatch(aid):
        abort(400)
    ext = ICON_EXT.get(request.mimetype)
    data = request.get_data()
    if not ext or len(data) > 1_500_000 or not data.startswith(ICON_MAGIC[ext]):
        return jsonify(ok=False, error="immagine non valida"), 400
    try:
        os.makedirs(ICONS_DIR, exist_ok=True)
        remove_icons(aid)
        with open(os.path.join(ICONS_DIR, f"{aid}.{ext}"), "wb") as f:
            f.write(data)
    except OSError:
        return jsonify(ok=False, error="Salvataggio non riuscito: controlla il volume /config"), 500
    return jsonify(ok=True)


@app.delete("/api/apps/<aid>/icon")
def api_icon_delete(aid):
    if not ID_RE.fullmatch(aid):
        abort(400)
    remove_icons(aid)
    return jsonify(ok=True)


@app.get("/api/icons/<aid>")
def api_icon_get(aid):
    if not ID_RE.fullmatch(aid):
        abort(404)
    p = icon_path(aid)
    if not p:
        abort(404)
    return send_file(p, max_age=86400)


# --- screenshot e installazione APK ----------------------------------------------------
INSTALL_ERRORS = {
    "INSTALL_FAILED_INSUFFICIENT_STORAGE": "Spazio insufficiente sulla TV",
    "INSTALL_FAILED_UPDATE_INCOMPATIBLE": "Sulla TV c'è già questa app firmata in modo diverso: disinstallala prima",
    "INSTALL_FAILED_VERSION_DOWNGRADE": "Sulla TV c'è già una versione più recente",
    "INSTALL_FAILED_NO_MATCHING_ABIS": "L'APK non è compatibile con il processore della TV",
    "INSTALL_FAILED_OLDER_SDK": "L'APK richiede una versione di Android più recente di quella della TV",
    "INSTALL_FAILED_INVALID_APK": "File APK non valido",
    "INSTALL_PARSE_FAILED_NOT_APK": "Il file non è un APK valido",
    "INSTALL_PARSE_FAILED_NO_CERTIFICATES": "APK non firmato",
    "INSTALL_FAILED_USER_RESTRICTED": "Installazione bloccata dalla TV",
}


def third_party_packages(tv):
    out = adb("-s", tv.serial, "shell", "pm list packages -3", timeout=12)
    return {l.split(":", 1)[1].strip() for l in out.splitlines() if l.startswith("package:")}


def run_install(tv, path):
    try:
        before = third_party_packages(tv)
        tv.install = {"state": "installing"}
        out = adb("-s", tv.serial, "install", "-r", "-t", path, timeout=420)
        if "Success" in out:
            new = sorted(third_party_packages(tv) - before)
            tv.install = {"state": "done", "package": new[0] if new else ""}
        else:
            m = re.search(r"INSTALL_[A-Z_]+", out)
            msg = INSTALL_ERRORS.get(m.group(0)) if m else None
            if not msg:
                msg = "Timeout: l'installazione ha impiegato troppo" if out == "timeout" else (
                    (out.splitlines() or ["Installazione non riuscita"])[-1][:160])
            tv.install = {"state": "error", "message": msg}
    except Exception:  # un thread non deve morire in silenzio
        tv.install = {"state": "error", "message": "Installazione non riuscita"}
    finally:
        try:
            os.remove(path)
        except OSError:
            pass


@app.get("/api/tv/<tid>/screenshot")
def api_screenshot(tid):
    tv = get_tv(tid)
    if tv.state != "device":
        return jsonify(ok=False, state=tv.state), 409
    if not tv._shot_lock.acquire(timeout=10):
        return jsonify(ok=False, error="Screenshot già in corso"), 429
    try:
        p = subprocess.run([ADB, "-s", tv.serial, "exec-out", "screencap", "-p"],
                           capture_output=True, timeout=15)
        data = p.stdout
    except (subprocess.TimeoutExpired, FileNotFoundError):
        data = b""
    finally:
        tv._shot_lock.release()
    if not data.startswith(b"\x89PNG"):
        return jsonify(ok=False, error="Screenshot non riuscito"), 500
    resp = Response(data, mimetype="image/png")
    resp.headers["Cache-Control"] = "no-store"
    return resp


@app.post("/api/tv/<tid>/install")
def api_install(tid):
    tv = get_tv(tid)
    if tv.state != "device":
        return jsonify(ok=False, state=tv.state), 409
    if tv.install.get("state") in ("uploading", "installing"):
        return jsonify(ok=False, error="Un'installazione è già in corso"), 409
    expected = request.content_length or 0
    if expected <= 0:
        return jsonify(ok=False, error="File vuoto"), 400
    if expected > MAX_APK:
        return jsonify(ok=False, error=f"File troppo grande (massimo {MAX_APK // 1048576} MB)"), 413
    tv.install = {"state": "uploading"}
    path = os.path.join(APK_DIR, f"{tv.id}-{int(time.time())}.apk")
    size = 0
    try:
        os.makedirs(APK_DIR, exist_ok=True)
        with open(path, "wb") as f:
            while True:
                chunk = request.stream.read(1 << 20)
                if not chunk:
                    break
                if size == 0 and not chunk.startswith(b"PK"):
                    raise ValueError("Il file non è un APK")
                size += len(chunk)
                f.write(chunk)
        if size != expected:
            raise ValueError("Caricamento interrotto")
    except ValueError as e:
        tv.install = {"state": "error", "message": str(e)}
    except OSError:
        tv.install = {"state": "error", "message": "Spazio insufficiente sul server per caricare il file"}
    except Exception:
        tv.install = {"state": "error", "message": "Caricamento non riuscito"}
    if tv.install["state"] == "error":
        try:
            os.remove(path)
        except OSError:
            pass
        return jsonify(ok=False, error=tv.install["message"]), 400
    tv.install = {"state": "installing"}
    threading.Thread(target=run_install, args=(tv, path), daemon=True).start()
    return jsonify(ok=True), 202


@app.get("/api/tv/<tid>/install")
def api_install_status(tid):
    return jsonify(ok=True, **get_tv(tid).install)


@app.get("/")
def index():
    return send_from_directory(app.static_folder, "index.html")


@app.after_request
def no_cache(resp):
    if not request.path.startswith("/api/"):
        resp.headers["Cache-Control"] = "no-cache"
    return resp
