"""One-command launch:  python launch.py   (installs missing deps, starts the API + UI, opens the browser)."""
import argparse
import importlib.util
import pathlib
import subprocess
import sys
import threading
import time
import webbrowser

ROOT = pathlib.Path(__file__).resolve().parent


def ensure_deps():
    missing = [m for m in ("numpy", "fastapi", "pydantic", "uvicorn") if importlib.util.find_spec(m) is None]
    if missing:
        print(f"Installing missing packages (one-time, needs internet): {', '.join(missing)}")
        try:
            subprocess.check_call([sys.executable, "-m", "pip", "install", "-r", str(ROOT / "requirements.txt")])
        except subprocess.CalledProcessError:
            sys.exit("\nCould not install the dependencies. This first run needs internet (about 20-40 MB of "
                     "Python wheels). Connect once and rerun, or install offline from pre-downloaded wheels:\n"
                     "  pip install --no-index --find-links wheels -r requirements.txt\n"
                     "If the laptop cannot be used at all, open demo_fallback/index.html instead.")


def main():
    ap = argparse.ArgumentParser(description="Launch the VoltTwin prototype")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--no-browser", action="store_true")
    a = ap.parse_args()
    import socket
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        if s.connect_ex((a.host if a.host != "0.0.0.0" else "127.0.0.1", a.port)) == 0:
            sys.exit(f"\nPort {a.port} is already in use, probably by an older VoltTwin window that is still running.\n"
                     f"Close that terminal window (or press Ctrl+C in it), then run this again, or start on another port:\n"
                     f"  python3 launch.py --port 8080")
    ensure_deps()
    sys.path.insert(0, str(ROOT))
    import uvicorn  # noqa: E402
    url = f"http://{a.host}:{a.port}/ui/"
    print(f"VoltTwin running at {url}   (API docs: http://{a.host}:{a.port}/docs)   Ctrl+C to stop")
    if not a.no_browser:
        threading.Thread(target=lambda: (time.sleep(1.2), webbrowser.open(url)), daemon=True).start()
    uvicorn.run("volttwin.api:app", host=a.host, port=a.port, log_level="warning")


if __name__ == "__main__":
    main()
