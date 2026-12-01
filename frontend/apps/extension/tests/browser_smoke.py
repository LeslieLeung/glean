"""Exercise the packaged extension with a local API fixture and a real browser."""

import argparse
import http.server
import json
import os
import pathlib
import shutil
import signal
import subprocess
import tempfile
import threading
import time

APP = pathlib.Path(__file__).resolve().parents[1] / "dist"


def run(browser: str, executable: str) -> bool:
    done = threading.Event()
    result = {}
    calls = []

    class Server(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, code, body=b""):
            self.send_response(code)
            if body:
                self.send_header("Content-Type", "text/html")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path == "/confirm":
                time.sleep(0.4)
                subprocess.run(["xdotool", "key", "space"], check=True)
                self.reply(204)
            elif self.path == "/api/extension/connection":
                self.reply(
                    204
                    if self.headers.get("Authorization") == "Bearer glean_smoke"
                    else 401
                )
            elif self.path == "/page":
                self.reply(
                    200,
                    b"<!doctype html><title>A field guide to RSS feeds</title><h1>A field guide to RSS feeds</h1>",
                )
            else:
                self.reply(404)

        def do_POST(self):
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if self.path == "/result":
                result.update(payload)
                self.reply(200)
                done.set()
                return
            if self.headers.get("Authorization") != "Bearer glean_smoke":
                self.reply(401)
                return
            assert not self.headers.get("Cookie")
            calls.append((self.path, payload))
            self.reply(409 if payload["url"].endswith("/duplicate.xml") else 201)

    with (
        http.server.ThreadingHTTPServer(("127.0.0.1", 0), Server) as server,
        tempfile.TemporaryDirectory() as directory,
    ):
        threading.Thread(target=server.serve_forever, daemon=True).start()
        origin = f"http://127.0.0.1:{server.server_port}"
        root = pathlib.Path(directory)
        ext = pathlib.Path(shutil.copytree(APP / browser, root / "extension"))
        manifest = json.loads((ext / "manifest.json").read_text())
        # A separate test build injects the background driver and pregrants the fixture host.
        manifest["host_permissions"] = ["http://127.0.0.1/*"]
        manifest["background"] = (
            {"service_worker": "smoke.js"}
            if browser == "chrome"
            else {"scripts": ["smoke.js"]}
        )
        (ext / "manifest.json").write_text(json.dumps(manifest))
        (ext / "fixture.html").write_text(
            '<!doctype html><title>Fixture driver</title><script src="driver.js"></script>'
        )
        (ext / "smoke.js").write_text("""
const api = globalThis.browser ?? globalThis.chrome
api.runtime.onInstalled.addListener(() => { api.tabs.create({url: api.runtime.getURL('fixture.html')}) })
""")
        (ext / "driver.js").write_text(
            """
const api = globalThis.browser ?? globalThis.chrome
const origin = ORIGIN
const wait = async (fn, label) => {
  for (let index = 0; index < 160; index++) {
    const value = await fn()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(label)
}
const check = (condition, label) => { if (!condition) throw new Error(label) }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function run() {
  try {
    const tab = await api.tabs.create({url: origin+'/page', active:true})
    await wait(async () => (await api.tabs.get(tab.id))?.status === 'complete', 'page did not load')
    await api.action.openPopup()
    const findPopup = () => api.extension.getViews({type:'popup'})[0]?.document
    let popup = await wait(findPopup, 'missing initial popup')
    await wait(() => popup.querySelector('#status').textContent === api.i18n.getMessage('setupNeeded'), 'missing setup message')
    popup.defaultView.close()
    await sleep(200)
    const options = await api.tabs.create({url:api.runtime.getURL('options.html'), active:true})
    const settings = await wait(() => api.extension.getViews().find(view => view.location.pathname === '/options.html')?.document, 'settings missing')
    await wait(() => settings.querySelector('#save') && !settings.querySelector('#save').disabled, 'settings not ready')
    settings.querySelector('#instance').value = origin
    settings.querySelector('#key').value = 'glean_smoke'
    settings.querySelector('#save').focus()
    await fetch(origin+'/confirm')
    await wait(() => settings.querySelector('#status').textContent === api.i18n.getMessage('connected'), 'connect failed: ' + settings.querySelector('#status').textContent).catch(error => { throw new Error(error.message + ' / ' + settings.querySelector('#status').textContent) })
    await sleep(400)
    await api.tabs.remove(options.id)
    await api.tabs.update(tab.id, {active:true})
    await sleep(300)
    await api.action.openPopup()
    popup = await wait(findPopup, 'missing configured popup')
    await wait(() => !popup.querySelector('#capture').hidden, 'capture form not visible')
    check(popup.querySelector('#feed-url').value === origin+'/page', 'current URL missing')
    check(popup.querySelector('#page-title').textContent === 'A field guide to RSS feeds', 'current title missing')
    popup.querySelector('#bookmark').click()
    await wait(() => popup.querySelector('#status').textContent === api.i18n.getMessage('bookmarked'), 'bookmark failed')
    await sleep(300)
    const input = popup.querySelector('#feed-url')
    input.value = origin + '/rss.xml'
    popup.querySelector('#subscribe').click()
    await wait(() => popup.querySelector('#status').textContent === api.i18n.getMessage('subscribed'), 'subscription failed')
    await sleep(300)
    input.value = origin + '/duplicate.xml'
    input.dispatchEvent(new popup.defaultView.Event('input'))
    popup.querySelector('#subscribe').click()
    await wait(() => popup.querySelector('#status').textContent === api.i18n.getMessage('alreadySubscribed'), 'duplicate state missing')
    await fetch(origin+'/result', {method:'POST', body:JSON.stringify({passed:true})})
  } catch (error) {
    await fetch(origin+'/result', {method:'POST', body:JSON.stringify({passed:false, error:String(error), stack:error.stack})})
  }
}
run()
""".replace("ORIGIN", json.dumps(origin))
        )
        if browser == "firefox":
            command = [
                "npx",
                "--yes",
                "web-ext@10.8.0",
                "run",
                "--source-dir",
                str(ext),
                "--firefox",
                executable,
                "--no-reload",
                "--no-input",
                "--pref=extensions.openPopupWithoutUserGesture.enabled=true",
            ]
        else:
            command = [
                executable,
                "--disable-dev-shm-usage",
                "--no-first-run",
                "--window-size=1000,680",
                "--window-position=0,0",
                "--no-default-browser-check",
                f"--user-data-dir={root / 'profile'}",
                f"--load-extension={ext}",
                "about:blank",
            ]
            # Hosted Ubuntu blocks user namespaces for the downloaded Chrome binary.
            # This CI-only browser has a disposable profile and loads the loopback fixture.
            if os.environ.get("GITHUB_ACTIONS") == "true":
                command.insert(1, "--no-sandbox")

        logfile = root / "browser.log"
        with logfile.open("w") as log:
            process = subprocess.Popen(
                command, stdout=log, stderr=subprocess.STDOUT, start_new_session=True
            )
            try:
                deadline = time.monotonic() + 60
                while not done.wait(0.25):
                    if (exit_code := process.poll()) is not None:
                        result.update(
                            passed=False,
                            error=f"{browser} exited with code {exit_code}",
                        )
                        break
                    if time.monotonic() >= deadline:
                        result.update(
                            passed=False, error=f"{browser} did not report test results"
                        )
                        break
            finally:
                if process.poll() is None:
                    os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait()
        server.shutdown()
        if result.get("passed"):
            expected = [
                (
                    "/api/extension/bookmarks",
                    {"url": origin + "/page", "title": "A field guide to RSS feeds"},
                ),
                ("/api/extension/subscriptions", {"url": origin + "/rss.xml"}),
                ("/api/extension/subscriptions", {"url": origin + "/duplicate.xml"}),
            ]
            assert calls == expected, calls
        if not result.get("passed"):
            print(logfile.read_text(errors="replace"))
        print(browser, result, calls, flush=True)
        return result.get("passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(
        description="Smoke-test Glean's extension in a real browser"
    )
    parser.add_argument("browser", choices=("chrome", "firefox"))
    parser.add_argument("executable", help="Path to the browser binary")
    args = parser.parse_args()
    raise SystemExit(0 if run(args.browser, args.executable) else 1)
