"""Unit and integration tests for deploy.sh.

Run with:
    python3 -m unittest discover -s scripts/tests -v
"""

from __future__ import annotations

import http.server
import json
import os
import pty
import select
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
DEPLOY_SCRIPT = REPO_ROOT / "deploy.sh"

MOCK_RELEASES = [
    {
        "tag_name": "v0.3.1-alpha.6",
        "draft": False,
        "prerelease": True,
        "published_at": "2026-11-30T05:59:42Z",
        "html_url": "https://github.com/LeslieLeung/glean/releases/tag/v0.3.1-alpha.6",
    },
    {
        "tag_name": "v0.3.0",
        "draft": False,
        "prerelease": False,
        "published_at": "2026-11-23T12:00:00Z",
        "html_url": "https://github.com/LeslieLeung/glean/releases/tag/v0.3.0",
    },
    {
        "tag_name": "v0.2.7",
        "draft": False,
        "prerelease": False,
        "published_at": "2026-11-01T10:00:00Z",
        "html_url": "https://github.com/LeslieLeung/glean/releases/tag/v0.2.7",
    },
    {
        "tag_name": "v0.3.2-draft",
        "draft": True,
        "prerelease": False,
        "published_at": "2026-12-01T00:00:00Z",
        "html_url": "https://github.com/LeslieLeung/glean/releases/tag/v0.3.2-draft",
    },
]

MOCK_GHCR_DIGESTS = {
    "latest": "sha256:remote0000000000000000000000000000000000000000000000000000000002",
    "0.3.1-alpha.6": "sha256:alpha600000000000000000000000000000000000000000000000000000000",
    "0.3.0": "sha256:03000000000000000000000000000000000000000000000000000000000000",
    "0.2.7": "sha256:02700000000000000000000000000000000000000000000000000000000000",
}


class MockRegistryAndGitHubServer:
    """Local HTTP server mocking GitHub API, raw.githubusercontent, and GHCR."""

    def __init__(self) -> None:
        self.digests = dict(MOCK_GHCR_DIGESTS)
        self.releases = list(MOCK_RELEASES)
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                pass

            def do_GET(self) -> None:
                if self.path.startswith("/repos/") and "/releases" in self.path:
                    payload = json.dumps(outer.releases).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                elif self.path.startswith("/token"):
                    payload = json.dumps({"token": "mock-token"}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(payload)
                elif self.path == "/seccomp.json":
                    payload = b'{"defaultAction":"SCMP_ACT_ERRNO"}\n'
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(payload)
                elif self.path.endswith("/docker-compose.pgvector.yml"):
                    payload = (REPO_ROOT / "docker-compose.pgvector.yml").read_bytes()
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(payload)
                elif self.path.endswith("/docker-compose.yml"):
                    payload = (REPO_ROOT / "docker-compose.yml").read_bytes()
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(payload)
                elif self.path.endswith("/docker-compose.article-renderer.yml"):
                    payload = (REPO_ROOT / "docker-compose.article-renderer.yml").read_bytes()
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(payload)
                elif self.path.endswith("/.env.example"):
                    payload = (REPO_ROOT / ".env.example").read_bytes()
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(payload)
                else:
                    self.send_response(404)
                    self.end_headers()

            def do_HEAD(self) -> None:
                if "/manifests/" in self.path:
                    tag = self.path.rsplit("/manifests/", 1)[-1]
                    digest = outer.digests.get(tag)
                    if digest:
                        self.send_response(200)
                        self.send_header("Docker-Content-Digest", digest)
                        self.end_headers()
                        return
                self.send_response(404)
                self.end_headers()

        self._server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base_url = f"http://127.0.0.1:{self._server.server_address[1]}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()


def make_fake_docker(bin_dir: Path, log_file: Path, local_digest: str = "") -> Path:
    """Create a fake docker executable that records compose invocations and mocks ps/inspect."""
    docker_bin = bin_dir / "fake-docker"
    docker_bin.write_text(
        f"""#!{sys.executable}
import json, os, re, sys

args = sys.argv[1:]
if args[:2] == ["compose", "version"]:
    print("Docker Compose version v2.29.0")
    sys.exit(0)

if args and args[0] == "compose" and "ps" in args and "-q" in args and "backend" in args:
    print("mock-backend-cid")
    sys.exit(0)

def load_containers():
    path = os.environ.get("MOCK_DOCKER_CONTAINERS_FILE", "")
    if path and os.path.exists(path):
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    return []

if args and args[0] == "compose" and "ps" in args and "-a" in args and "-q" in args:
    if os.environ.get("MOCK_FAIL_STATUS_QUERY") == "1":
        sys.stderr.write("Cannot connect to the Docker daemon\\n")
        sys.exit(1)
    for c in load_containers():
        print(c["id"])
    sys.exit(0)

if args and args[0] == "compose" and "config" in args and "--services" in args:
    if os.environ.get("MOCK_FAIL_STATUS_QUERY") == "1":
        sys.exit(1)
    override = os.environ.get("MOCK_COMPOSE_SERVICES", "")
    if override:
        for svc in override.split(","):
            svc = svc.strip()
            if svc:
                print(svc)
        sys.exit(0)
    seen = []
    i = 1
    while i < len(args):
        if args[i] == "-f" and i + 1 < len(args):
            fpath = args[i + 1]
            if os.path.isfile(fpath):
                in_services = False
                with open(fpath, encoding="utf-8") as fh:
                    for raw_line in fh:
                        if raw_line.startswith("services:"):
                            in_services = True
                            continue
                        if in_services:
                            if raw_line and not raw_line[0].isspace() and not raw_line.startswith("#"):
                                in_services = False
                                continue
                            m = re.match(r"^  ([a-zA-Z0-9_-]+):\\s*(?:#.*)?$", raw_line)
                            if m and m.group(1) not in seen:
                                seen.append(m.group(1))
            i += 2
        else:
            i += 1
    for svc in seen:
        print(svc)
    sys.exit(0)

if args and args[0] == "ps":
    containers = load_containers()
    filters = []
    i = 1
    while i < len(args):
        if args[i] == "--filter" and i + 1 < len(args):
            filters.append(args[i + 1])
            i += 2
        else:
            i += 1
    for c in containers:
        matched = True
        for f in filters:
            if f.startswith("label="):
                kv = f[len("label="):]
                k, _, v = kv.partition("=")
                if c.get("labels", {{}}).get(k) != v:
                    matched = False
            elif f.startswith("name="):
                pat = f[len("name="):]
                name = "/" + c.get("name", "").lstrip("/")
                if not re.search(pat, name):
                    matched = False
        if matched:
            print(c["id"])
    sys.exit(0)

if args and args[0] == "volume" and len(args) > 1 and args[1] == "ls":
    vol_path = os.environ.get("MOCK_DOCKER_VOLUMES_FILE", "")
    volumes = []
    if vol_path and os.path.exists(vol_path):
        with open(vol_path, encoding="utf-8") as fh:
            volumes = json.load(fh)
    filters = []
    i = 2
    while i < len(args):
        if args[i] == "--filter" and i + 1 < len(args):
            filters.append(args[i + 1])
            i += 2
        else:
            i += 1
    for v in volumes:
        matched = True
        for f in filters:
            if f.startswith("label="):
                kv = f[len("label="):]
                k, _, val = kv.partition("=")
                if v.get("labels", {{}}).get(k) != val:
                    matched = False
            elif f.startswith("name="):
                pat = f[len("name="):]
                if not re.search(pat, v.get("name", "")):
                    matched = False
        if matched:
            print(v["name"])
    sys.exit(0)

if args and args[0] == "inspect":
    fmt = ""
    targets = []
    i = 1
    while i < len(args):
        if args[i] == "--format" and i + 1 < len(args):
            fmt = args[i + 1]
            i += 2
        else:
            targets.append(args[i])
            i += 1
    containers = {{c["id"]: c for c in load_containers()}}
    if targets and all(t in containers for t in targets):
        for target in targets:
            c = containers[target]
            if "|" in fmt and "com.docker.compose.service" in fmt and ".State.Status" in fmt:
                svc = c.get("labels", {{}}).get("com.docker.compose.service", "")
                st = c.get("status", "running")
                hl = c.get("health", "")
                print(f"{{svc}}|{{st}}|{{hl}}")
            elif "com.docker.compose.project.working_dir" in fmt:
                print(c.get("labels", {{}}).get("com.docker.compose.project.working_dir", ""))
            elif "com.docker.compose.project.config_files" in fmt:
                print(c.get("labels", {{}}).get("com.docker.compose.project.config_files", ""))
            elif "com.docker.compose.project.environment_file" in fmt:
                print(c.get("labels", {{}}).get("com.docker.compose.project.environment_file", ""))
            elif "com.docker.compose.project" in fmt:
                print(c.get("labels", {{}}).get("com.docker.compose.project", ""))
            elif "com.docker.compose.service" in fmt:
                print(c.get("labels", {{}}).get("com.docker.compose.service", ""))
            elif ".State.Status" in fmt:
                print(c.get("status", "running"))
            elif ".Config.Image" in fmt:
                print(c.get("image", ""))
            elif ".Config.Env" in fmt:
                for item in c.get("env", []):
                    print(item)
            elif ".HostConfig.SecurityOpt" in fmt:
                for item in c.get("security_opt", []):
                    print(item)
        sys.exit(0)
    if "RepoDigests" in fmt:
        digest = os.environ.get("MOCK_LOCAL_DIGEST", {local_digest!r})
        if digest:
            print(f"ghcr.io/leslieleung/glean-backend@{{digest}}")
        sys.exit(0)
    if "{{{{.Image}}}}" in fmt:
        print("sha256:mockimageid")
        sys.exit(0)
    sys.exit(0)

docker_cfg_dir = os.environ.get("DOCKER_CONFIG", "")
docker_cfg_json = None
has_contexts = False
has_cli_plugins = False
if docker_cfg_dir:
    cfg_file = os.path.join(docker_cfg_dir, "config.json")
    if os.path.isfile(cfg_file):
        with open(cfg_file, encoding="utf-8") as fh:
            docker_cfg_json = json.load(fh)
    has_contexts = os.path.isfile(os.path.join(docker_cfg_dir, "contexts", "meta.json"))
    has_cli_plugins = os.path.isfile(os.path.join(docker_cfg_dir, "cli-plugins", "docker-compose"))

record = {{
    "args": args,
    "IMAGE_TAG": os.environ.get("IMAGE_TAG", ""),
    "GLEAN_CHROMIUM_SECCOMP_PROFILE": os.environ.get("GLEAN_CHROMIUM_SECCOMP_PROFILE", ""),
    "DOCKER_CONFIG": docker_cfg_dir,
    "docker_cfg_json": docker_cfg_json,
    "has_contexts": has_contexts,
    "has_cli_plugins": has_cli_plugins,
}}
with open({str(log_file)!r}, "a", encoding="utf-8") as fh:
    fh.write(json.dumps(record) + "\\n")

if os.environ.get("MOCK_FAIL_WITH_KEYCHAIN_IF_CREDS_STORE") == "1":
    cfg = docker_cfg_json if isinstance(docker_cfg_json, dict) else {{}}
    contains_auth = bool(cfg.get("credsStore")) or bool(cfg.get("credHelpers")) or bool(cfg.get("auths"))
    effective_store = cfg.get("credsStore", "") if contains_auth else "osxkeychain"
    has_helper = any(bool(v) for v in (cfg.get("credHelpers") or {{}}).values())
    if effective_store or has_helper:
        sys.stderr.write(
            'failed to solve: error getting credentials - err: exit status 1, '
            'out: `keychain cannot be accessed because the current session does not allow user interaction. '
            'The keychain may be locked; unlock it by running "security -v unlock-keychain ~/Library/Keychains/login.keychain-db" and try again`\\n'
        )
        sys.exit(1)

if os.environ.get("MOCK_FAIL_GENERIC_ERROR") == "1":
    msg = os.environ.get("MOCK_FAIL_MESSAGE", "Error response from daemon: dial tcp: i/o timeout")
    code = int(os.environ.get("MOCK_EXIT_CODE", "1"))
    if msg:
        sys.stderr.write(msg + "\\n")
    sys.exit(code)

fail_subcmd = os.environ.get("MOCK_FAIL_SUBCOMMAND", "")
if fail_subcmd and fail_subcmd in args:
    msg = os.environ.get("MOCK_FAIL_MESSAGE", f"Error response from daemon: {{fail_subcmd}} failed")
    code = int(os.environ.get("MOCK_EXIT_CODE", "1"))
    if msg:
        sys.stderr.write(msg + "\\n")
    sys.exit(code)
""",
        encoding="utf-8",
    )
    docker_bin.chmod(docker_bin.stat().st_mode | stat.S_IXUSR)
    return docker_bin


class DeployScriptTest(unittest.TestCase):
    server: MockRegistryAndGitHubServer

    @classmethod
    def setUpClass(cls) -> None:
        cls.server = MockRegistryAndGitHubServer()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.close()

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.deploy_dir = self.root / "deploy"
        self.deploy_dir.mkdir()
        self.bin_dir = self.root / "bin"
        self.bin_dir.mkdir()
        self.docker_log = self.root / "docker.jsonl"
        self.fake_docker = make_fake_docker(self.bin_dir, self.docker_log)

        # Copy compose files & .env.example
        for fname in (
            "docker-compose.yml",
            "docker-compose.pgvector.yml",
            "docker-compose.article-renderer.yml",
            ".env.example",
        ):
            shutil.copy2(REPO_ROOT / fname, self.deploy_dir / fname)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def base_env(self, **extra: str) -> dict[str, str]:
        env = os.environ.copy()
        env.update(
            {
                "NO_COLOR": "1",
                "GLEAN_DEPLOY_DIR": str(self.deploy_dir),
                "GLEAN_GITHUB_API_BASE": self.server.base_url,
                "GLEAN_RAW_BASE": self.server.base_url,
                "GLEAN_GHCR_BASE": self.server.base_url,
                "GLEAN_SECCOMP_URL": f"{self.server.base_url}/seccomp.json",
                "GLEAN_DOCKER_CMD": str(self.fake_docker),
            }
        )
        env.update(extra)
        return env

    def run_deploy(
        self,
        *args: str,
        stdin: str | None = None,
        env_extra: dict[str, str] | None = None,
        cwd: Path | None = None,
    ) -> subprocess.CompletedProcess[str]:
        env = self.base_env(**(env_extra or {}))
        return subprocess.run(
            ["bash", str(DEPLOY_SCRIPT), *args],
            input=stdin,
            text=True,
            capture_output=True,
            env=env,
            cwd=str(cwd) if cwd is not None else None,
            check=False,
        )

    def read_docker_calls(self) -> list[dict]:
        if not self.docker_log.exists():
            return []
        return [
            json.loads(line)
            for line in self.docker_log.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]

    def write_plan(self, **overrides: str) -> None:
        plan = {
            "DEPLOY_VECTOR_BACKEND": "pgvector",
            "DEPLOY_ARTICLE_RENDERER": "false",
            "DEPLOY_CHROMIUM_SECCOMP_PROFILE": "",
            "DEPLOY_RELEASE_CHANNEL": "stable",
            "DEPLOY_RELEASE_TAG": "latest",
            "DEPLOY_IMAGE_TAG": "latest",
            "DEPLOY_ENV_FILE": ".env",
            "DEPLOY_PROJECT_NAME": "",
            "DEPLOY_EXTRA_COMPOSE_FILES": "",
        }
        plan.update(overrides)
        lines = [f"{k}={v}" for k, v in plan.items()]
        (self.deploy_dir / ".glean-deploy.conf").write_text(
            "\n".join(lines) + "\n", encoding="utf-8"
        )

    def test_init_pgvector_with_chromium_sidecar_and_persists_plan(self) -> None:
        # Answers for interactive init:
        # 1. vector backend: 1 (pgvector)
        # 2. chromium sidecar: y -> seccomp path default -> download seccomp: y
        # 3. release channel: 1 (stable), version option: 1 (latest)
        # 4. env file: default (.env), web port: 8080, admin port: 3002,
        #    gen pg pass: y, create admin: y, admin user: superadmin
        # 5. advanced options: n
        # 6. start now: n
        answers = (
            "\n".join(
                [
                    "1",
                    "y",
                    "",
                    "y",
                    "1",
                    "1",
                    "",
                    "8080",
                    "3002",
                    "y",
                    "y",
                    "superadmin",
                    "n",
                    "n",
                ]
            )
            + "\n"
        )

        res = self.run_deploy("init", stdin=answers)
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)

        conf = (self.deploy_dir / ".glean-deploy.conf").read_text(encoding="utf-8")
        self.assertIn("DEPLOY_VECTOR_BACKEND=pgvector", conf)
        self.assertIn("DEPLOY_ARTICLE_RENDERER=true", conf)
        self.assertIn("DEPLOY_CHROMIUM_SECCOMP_PROFILE=chromium-seccomp.json", conf)
        self.assertIn("DEPLOY_IMAGE_TAG=latest", conf)

        seccomp = self.deploy_dir / "chromium-seccomp.json"
        self.assertTrue(seccomp.is_file())

        env_text = (self.deploy_dir / ".env").read_text(encoding="utf-8")
        self.assertIn("WEB_PORT=8080", env_text)
        self.assertIn("ADMIN_PORT=3002", env_text)
        self.assertIn("VECTOR_BACKEND=pgvector", env_text)
        self.assertIn("IMAGE_TAG=latest", env_text)
        self.assertIn("CREATE_ADMIN=true", env_text)
        self.assertIn("ADMIN_USERNAME=superadmin", env_text)
        self.assertIn(f"GLEAN_CHROMIUM_SECCOMP_PROFILE={seccomp}", env_text)
        self.assertNotIn("SECRET_KEY=\n", env_text)

    def test_init_milvus_and_pick_release_from_list(self) -> None:
        # 1. milvus (2)
        # 2. sidecar (n)
        # 3. channel (1=stable), version option (2=pick from GitHub), pick [1] = v0.3.0
        # 4. env file default, ports default, pg pass n, create admin n
        # 5. advanced n
        # 6. start now n
        answers = (
            "\n".join(
                [
                    "2",
                    "n",
                    "1",
                    "2",
                    "1",
                    "",
                    "",
                    "",
                    "n",
                    "n",
                    "n",
                    "n",
                ]
            )
            + "\n"
        )

        res = self.run_deploy("init", stdin=answers)
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)

        conf = (self.deploy_dir / ".glean-deploy.conf").read_text(encoding="utf-8")
        self.assertIn("DEPLOY_VECTOR_BACKEND=milvus", conf)
        self.assertIn("DEPLOY_RELEASE_TAG=v0.3.0", conf)
        self.assertIn("DEPLOY_IMAGE_TAG=0.3.0", conf)

        env_text = (self.deploy_dir / ".env").read_text(encoding="utf-8")
        self.assertIn("IMAGE_TAG=0.3.0", env_text)
        self.assertIn("VECTOR_BACKEND=milvus", env_text)

    def test_compose_wrappers_pgvector_without_sidecar(self) -> None:
        self.write_plan(
            DEPLOY_VECTOR_BACKEND="pgvector",
            DEPLOY_ARTICLE_RENDERER="false",
            DEPLOY_RELEASE_TAG="v0.3.0",
            DEPLOY_IMAGE_TAG="0.3.0",
        )
        (self.deploy_dir / ".env").write_text("SECRET_KEY=0123456789abcdef0123456789abcdef\n")

        for cmd in (
            ("up",),
            ("down", "-v"),
            ("logs",),
            ("logs", "backend", "--tail=20"),
            ("pull",),
            ("restart", "worker"),
            ("ps",),
            ("exec", "backend", "echo", "ok"),
            ("compose", "top"),
        ):
            res = self.run_deploy(*cmd)
            self.assertEqual(res.returncode, 0, msg=f"{cmd}: {res.stdout}{res.stderr}")

        calls = self.read_docker_calls()
        self.assertEqual(len(calls), 9)

        # up defaults to -d, no --build when sidecar disabled, uses pgvector file
        self.assertIn(str(self.deploy_dir / "docker-compose.pgvector.yml"), calls[0]["args"])
        self.assertNotIn(
            str(self.deploy_dir / "docker-compose.article-renderer.yml"), calls[0]["args"]
        )
        self.assertEqual(calls[0]["args"][-2:], ["up", "-d"])
        self.assertEqual(calls[0]["IMAGE_TAG"], "0.3.0")

        # down passes -v
        self.assertEqual(calls[1]["args"][-2:], ["down", "-v"])
        # logs default
        self.assertEqual(calls[2]["args"][-3:], ["logs", "-f", "--tail=100"])
        # logs custom args
        self.assertEqual(calls[3]["args"][-3:], ["logs", "backend", "--tail=20"])
        # pull without sidecar does not add --ignore-buildable
        self.assertEqual(calls[4]["args"][-1:], ["pull"])
        # restart
        self.assertEqual(calls[5]["args"][-2:], ["restart", "worker"])
        # ps
        self.assertEqual(calls[6]["args"][-1:], ["ps"])
        # exec
        self.assertEqual(calls[7]["args"][-4:], ["exec", "backend", "echo", "ok"])
        # raw compose passthrough
        self.assertEqual(calls[8]["args"][-1:], ["top"])

    def test_compose_wrappers_with_chromium_sidecar(self) -> None:
        seccomp = self.deploy_dir / "chromium-seccomp.json"
        seccomp.write_text("{}\n", encoding="utf-8")
        self.write_plan(
            DEPLOY_VECTOR_BACKEND="pgvector",
            DEPLOY_ARTICLE_RENDERER="true",
            DEPLOY_CHROMIUM_SECCOMP_PROFILE="chromium-seccomp.json",
            DEPLOY_IMAGE_TAG="latest",
        )
        (self.deploy_dir / ".env").write_text("SECRET_KEY=0123456789abcdef0123456789abcdef\n")

        self.assertEqual(self.run_deploy("up").returncode, 0)
        self.assertEqual(self.run_deploy("up", "--build").returncode, 0)
        self.assertEqual(self.run_deploy("up", "--foreground").returncode, 0)
        self.assertEqual(self.run_deploy("pull").returncode, 0)

        calls = self.read_docker_calls()
        self.assertEqual(len(calls), 4)
        for c in calls:
            self.assertIn(str(self.deploy_dir / "docker-compose.article-renderer.yml"), c["args"])
            self.assertEqual(c["GLEAN_CHROMIUM_SECCOMP_PROFILE"], str(seccomp))

        self.assertEqual(calls[0]["args"][-2:], ["up", "-d"])
        self.assertEqual(calls[1]["args"][-3:], ["up", "-d", "--build"])
        self.assertEqual(calls[2]["args"][-1:], ["up"])
        self.assertEqual(calls[3]["args"][-1:], ["pull"])

    def _write_sidecar_plan(self) -> Path:
        seccomp = self.deploy_dir / "chromium-seccomp.json"
        self.write_plan(
            DEPLOY_VECTOR_BACKEND="pgvector",
            DEPLOY_ARTICLE_RENDERER="true",
            DEPLOY_CHROMIUM_SECCOMP_PROFILE="chromium-seccomp.json",
            DEPLOY_IMAGE_TAG="latest",
        )
        (self.deploy_dir / ".env").write_text(
            "SECRET_KEY=0123456789abcdef0123456789abcdef\n",
            encoding="utf-8",
        )
        return seccomp

    def _renderer_container(self, security_opt: str) -> Path:
        return self.write_mock_containers(
            [
                {
                    "id": "cid-renderer",
                    "name": "glean-article-renderer-1",
                    "status": "created",
                    "image": "glean-article-renderer",
                    "security_opt": [security_opt],
                    "labels": {
                        "com.docker.compose.service": "article-renderer",
                        "com.docker.compose.project.working_dir": str(self.deploy_dir),
                    },
                }
            ]
        )

    def test_up_adds_faccessat2_and_replaces_stale_renderer(self) -> None:
        seccomp = self._write_sidecar_plan()
        seccomp.write_text(
            json.dumps(
                {
                    "defaultAction": "SCMP_ACT_ERRNO",
                    "syscalls": [{"names": ["read"], "action": "SCMP_ACT_ALLOW", "args": []}],
                }
            )
            + "\n",
            encoding="utf-8",
        )
        containers = self._renderer_container(
            'seccomp={"defaultAction":"SCMP_ACT_ERRNO","syscalls":[{"names":["read"]}]}'
        )
        res = self.run_deploy("up", env_extra={"MOCK_DOCKER_CONTAINERS_FILE": str(containers)})
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        self.assertIn("faccessat2", res.stdout)
        patched = json.loads(seccomp.read_text(encoding="utf-8"))
        names = [name for entry in patched["syscalls"] for name in entry["names"]]
        self.assertIn("read", names)
        self.assertIn("faccessat2", names)
        removed = [call["args"] for call in self.read_docker_calls() if call["args"][:2] == ["rm", "-f"]]
        self.assertEqual(removed, [["rm", "-f", "cid-renderer"]])

    def test_restart_recreates_renderer_when_seccomp_lacks_faccessat2(self) -> None:
        seccomp = self._write_sidecar_plan()
        seccomp.write_text(
            json.dumps(
                {
                    "defaultAction": "SCMP_ACT_ERRNO",
                    "syscalls": [
                        {"names": ["faccessat2"], "action": "SCMP_ACT_ALLOW", "args": []}
                    ],
                }
            )
            + "\n",
            encoding="utf-8",
        )
        before = seccomp.read_text(encoding="utf-8")
        containers = self._renderer_container(
            'seccomp={"defaultAction":"SCMP_ACT_ERRNO","syscalls":[{"names":["read"]}]}'
        )
        res = self.run_deploy(
            "restart", env_extra={"MOCK_DOCKER_CONTAINERS_FILE": str(containers)}
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        self.assertEqual(seccomp.read_text(encoding="utf-8"), before)
        calls = [call["args"] for call in self.read_docker_calls()]
        self.assertIn(["rm", "-f", "cid-renderer"], calls)
        self.assertTrue(
            any(args[-4:] == ["up", "-d", "--no-deps", "article-renderer"] for args in calls)
        )

    def test_up_keeps_profile_that_already_allows_faccessat2(self) -> None:
        seccomp = self._write_sidecar_plan()
        body = (
            json.dumps(
                {
                    "defaultAction": "SCMP_ACT_ERRNO",
                    "syscalls": [
                        {"names": ["faccessat2"], "action": "SCMP_ACT_ALLOW", "args": []}
                    ],
                }
            )
            + "\n"
        )
        seccomp.write_text(body, encoding="utf-8")
        containers = self._renderer_container(
            'seccomp={"defaultAction":"SCMP_ACT_ERRNO","syscalls":[{"names":["faccessat2"]}]}'
        )
        res = self.run_deploy("up", env_extra={"MOCK_DOCKER_CONTAINERS_FILE": str(containers)})
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        self.assertEqual(seccomp.read_text(encoding="utf-8"), body)
        self.assertFalse(
            any(call["args"][:2] == ["rm", "-f"] for call in self.read_docker_calls())
        )

    def test_up_named_service_does_not_remove_stale_renderer(self) -> None:
        seccomp = self._write_sidecar_plan()
        seccomp.write_text(
            json.dumps(
                {
                    "defaultAction": "SCMP_ACT_ERRNO",
                    "syscalls": [{"names": ["read"], "action": "SCMP_ACT_ALLOW", "args": []}],
                }
            )
            + "\n",
            encoding="utf-8",
        )
        containers = self._renderer_container(
            'seccomp={"defaultAction":"SCMP_ACT_ERRNO","syscalls":[{"names":["read"]}]}'
        )
        res = self.run_deploy(
            "up", "worker", env_extra={"MOCK_DOCKER_CONTAINERS_FILE": str(containers)}
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        calls = [call["args"] for call in self.read_docker_calls()]
        self.assertFalse(any(args[:2] == ["rm", "-f"] for args in calls))
        self.assertTrue(any(args[-3:] == ["up", "-d", "worker"] for args in calls))

    def test_restart_timeout_flag_still_replaces_stale_renderer(self) -> None:
        seccomp = self._write_sidecar_plan()
        seccomp.write_text(
            json.dumps(
                {
                    "defaultAction": "SCMP_ACT_ERRNO",
                    "syscalls": [
                        {"names": ["faccessat2"], "action": "SCMP_ACT_ALLOW", "args": []}
                    ],
                }
            )
            + "\n",
            encoding="utf-8",
        )
        containers = self._renderer_container(
            'seccomp={"defaultAction":"SCMP_ACT_ERRNO","syscalls":[{"names":["read"]}]}'
        )
        res = self.run_deploy(
            "restart",
            "-t",
            "30",
            env_extra={"MOCK_DOCKER_CONTAINERS_FILE": str(containers)},
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        calls = [call["args"] for call in self.read_docker_calls()]
        self.assertIn(["rm", "-f", "cid-renderer"], calls)
        self.assertTrue(
            any(args[-4:] == ["up", "-d", "--no-deps", "article-renderer"] for args in calls)
        )

    def test_restart_timeout_for_other_service_keeps_renderer(self) -> None:
        seccomp = self._write_sidecar_plan()
        seccomp.write_text("{}\n", encoding="utf-8")
        containers = self._renderer_container(
            'seccomp={"defaultAction":"SCMP_ACT_ERRNO","syscalls":[{"names":["read"]}]}'
        )
        res = self.run_deploy(
            "restart",
            "--timeout",
            "30",
            "worker",
            env_extra={"MOCK_DOCKER_CONTAINERS_FILE": str(containers)},
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        calls = [call["args"] for call in self.read_docker_calls()]
        self.assertFalse(any(args[:2] == ["rm", "-f"] for args in calls))
        self.assertTrue(
            any(args[-4:] == ["restart", "--timeout", "30", "worker"] for args in calls)
        )

    def test_dry_run_does_not_remove_stale_renderer(self) -> None:
        seccomp = self._write_sidecar_plan()
        seccomp.write_text("{}\n", encoding="utf-8")
        containers = self._renderer_container(
            'seccomp={"defaultAction":"SCMP_ACT_ERRNO","syscalls":[{"names":["read"]}]}'
        )
        env_extra = {"MOCK_DOCKER_CONTAINERS_FILE": str(containers)}
        for args in (("up", "--dry-run"), ("restart", "--dry-run"), ("start", "--dry-run")):
            self.docker_log.write_text("", encoding="utf-8")
            res = self.run_deploy(*args, env_extra=env_extra)
            self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
            calls = [call["args"] for call in self.read_docker_calls()]
            self.assertFalse(any(call[:2] == ["rm", "-f"] for call in calls), msg=args)
            self.assertTrue(any("--dry-run" in call for call in calls), msg=args)

    def test_lifecycle_help_does_not_replace_stale_renderer(self) -> None:
        seccomp = self._write_sidecar_plan()
        seccomp.write_text("{}\n", encoding="utf-8")
        containers = self._renderer_container(
            'seccomp={"defaultAction":"SCMP_ACT_ERRNO","syscalls":[{"names":["read"]}]}'
        )
        env_extra = {"MOCK_DOCKER_CONTAINERS_FILE": str(containers)}
        for args in (("restart", "--help"), ("restart", "-h"), ("start", "--help"), ("start", "-h")):
            self.docker_log.write_text("", encoding="utf-8")
            res = self.run_deploy(*args, env_extra=env_extra)
            self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
            calls = [call["args"] for call in self.read_docker_calls()]
            self.assertFalse(any(call[:2] == ["rm", "-f"] for call in calls), msg=args)
            self.assertFalse(
                any(call[-4:] == ["up", "-d", "--no-deps", "article-renderer"] for call in calls),
                msg=args,
            )
            self.assertTrue(any(args[-1] in call for call in calls), msg=args)

    def test_check_update_pinned_stable_and_prerelease_channels(self) -> None:
        # Pinned v0.2.7 on stable channel -> update available (v0.3.0)
        self.write_plan(
            DEPLOY_RELEASE_CHANNEL="stable",
            DEPLOY_RELEASE_TAG="v0.2.7",
            DEPLOY_IMAGE_TAG="0.2.7",
        )
        res = self.run_deploy("check-update", "--exit-code")
        self.assertEqual(res.returncode, 10, msg=res.stdout + res.stderr)
        self.assertIn("Update available: v0.2.7 -> v0.3.0", res.stdout)

        # Pinned v0.3.0 on stable channel -> up to date (even though v0.3.1-alpha.6 exists)
        self.write_plan(
            DEPLOY_RELEASE_CHANNEL="stable",
            DEPLOY_RELEASE_TAG="v0.3.0",
            DEPLOY_IMAGE_TAG="0.3.0",
        )
        res = self.run_deploy("check-update", "--exit-code")
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        self.assertIn("latest stable release (v0.3.0)", res.stdout)
        self.assertIn("v0.3.1-alpha.6", res.stdout)

        # Pinned v0.3.0 on prerelease channel -> update available (v0.3.1-alpha.6)
        self.write_plan(
            DEPLOY_RELEASE_CHANNEL="prerelease",
            DEPLOY_RELEASE_TAG="v0.3.0",
            DEPLOY_IMAGE_TAG="0.3.0",
        )
        res = self.run_deploy("check-update", "--exit-code")
        self.assertEqual(res.returncode, 10, msg=res.stdout + res.stderr)
        self.assertIn("Update available: v0.3.0 -> v0.3.1-alpha.6", res.stdout)

    def test_check_update_latest_digest_comparison(self) -> None:
        self.write_plan(DEPLOY_RELEASE_TAG="latest", DEPLOY_IMAGE_TAG="latest")

        # Outdated local digest
        res = self.run_deploy(
            "check-update",
            "--exit-code",
            env_extra={
                "MOCK_LOCAL_DIGEST": "sha256:old000000000000000000000000000000000000000000000000000000000001"
            },
        )
        self.assertEqual(res.returncode, 10, msg=res.stdout + res.stderr)
        self.assertIn("newer 'latest' image is available", res.stdout)

        # Matching local digest
        res = self.run_deploy(
            "check-update",
            "--exit-code",
            env_extra={"MOCK_LOCAL_DIGEST": MOCK_GHCR_DIGESTS["latest"]},
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        self.assertIn("matches remote GHCR digest", res.stdout)

    def test_version_switch_direct_and_update_command(self) -> None:
        self.write_plan(
            DEPLOY_RELEASE_CHANNEL="stable",
            DEPLOY_RELEASE_TAG="v0.2.7",
            DEPLOY_IMAGE_TAG="0.2.7",
        )
        (self.deploy_dir / ".env").write_text(
            "SECRET_KEY=0123456789abcdef0123456789abcdef\n"
            "CUSTOM_VAL=literal-$DO_NOT_EXPAND\n"
            "IMAGE_TAG=0.2.7\n",
            encoding="utf-8",
        )

        # Switch to prerelease tag directly with --apply
        res = self.run_deploy("version", "v0.3.1-alpha.6", "--apply")
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        self.assertIn("IMAGE_TAG=0.3.1-alpha.6", (self.deploy_dir / ".env").read_text())
        self.assertIn("CUSTOM_VAL=literal-$DO_NOT_EXPAND", (self.deploy_dir / ".env").read_text())
        self.assertIn(
            "DEPLOY_RELEASE_TAG=v0.3.1-alpha.6",
            (self.deploy_dir / ".glean-deploy.conf").read_text(),
        )
        calls = self.read_docker_calls()
        self.assertEqual([c["args"][-1] for c in calls], ["pull", "-d"])

        # Downgrade warning when going back to v0.2.7
        res = self.run_deploy("version", "v0.2.7", "--no-apply")
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        self.assertIn("Downgrading from v0.3.1-alpha.6 to v0.2.7", res.stderr)

        # `update -y` upgrades from v0.2.7 to v0.3.0 (stable channel)
        self.docker_log.unlink(missing_ok=True)
        res = self.run_deploy("-y", "update")
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        self.assertIn(
            "DEPLOY_RELEASE_TAG=v0.3.0", (self.deploy_dir / ".glean-deploy.conf").read_text()
        )
        self.assertIn("IMAGE_TAG=0.3.0", (self.deploy_dir / ".env").read_text())
        calls = self.read_docker_calls()
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0]["IMAGE_TAG"], "0.3.0")
        self.assertEqual(calls[1]["IMAGE_TAG"], "0.3.0")

    def test_interactive_version_selector_via_pty(self) -> None:
        self.write_plan(DEPLOY_RELEASE_TAG="latest", DEPLOY_IMAGE_TAG="latest")
        (self.deploy_dir / ".env").write_text("SECRET_KEY=0123456789abcdef0123456789abcdef\n")

        master_fd, slave_fd = pty.openpty()
        proc = subprocess.Popen(
            ["bash", str(DEPLOY_SCRIPT), "version", "--no-apply"],
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            env=self.base_env(),
            close_fds=True,
        )
        os.close(slave_fd)

        output_chunks: list[bytes] = []
        sent_choice = False
        deadline = time.time() + 10.0
        try:
            while time.time() < deadline:
                rlist, _, _ = select.select([master_fd], [], [], 0.2)
                if rlist:
                    try:
                        chunk = os.read(master_fd, 4096)
                    except OSError:
                        break
                    if not chunk:
                        break
                    output_chunks.append(chunk)
                    joined = b"".join(output_chunks).decode("utf-8", errors="replace")
                    if not sent_choice and "Select version number" in joined:
                        # [2] is v0.3.0 in MOCK_RELEASES
                        os.write(master_fd, b"2\n")
                        sent_choice = True
                if proc.poll() is not None:
                    break
            proc.wait(timeout=5)
        finally:
            os.close(master_fd)

        text = b"".join(output_chunks).decode("utf-8", errors="replace")
        self.assertEqual(proc.returncode, 0, msg=text)
        self.assertIn("v0.3.0", text)
        self.assertIn(
            "DEPLOY_RELEASE_TAG=v0.3.0", (self.deploy_dir / ".glean-deploy.conf").read_text()
        )
        self.assertIn(
            "DEPLOY_IMAGE_TAG=0.3.0", (self.deploy_dir / ".glean-deploy.conf").read_text()
        )

    def test_python3_json_fallback_without_jq(self) -> None:
        # Build a restricted PATH without jq
        no_jq_dir = self.root / "no-jq-bin"
        no_jq_dir.mkdir()
        for tool in (
            "bash",
            "curl",
            "python3",
            "grep",
            "awk",
            "tr",
            "mktemp",
            "mv",
            "rm",
            "cp",
            "chmod",
            "dirname",
            "basename",
            "env",
            "head",
            "mkdir",
        ):
            found = shutil.which(tool)
            if found:
                os.symlink(found, no_jq_dir / tool)

        self.write_plan(DEPLOY_RELEASE_TAG="v0.2.7", DEPLOY_IMAGE_TAG="0.2.7")
        res = self.run_deploy(
            "releases",
            "--stable-only",
            env_extra={"PATH": str(no_jq_dir)},
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        self.assertIn("v0.3.0", res.stdout)
        self.assertIn("v0.2.7", res.stdout)
        self.assertNotIn("v0.3.1-alpha.6", res.stdout)

    def test_config_parser_does_not_execute_shell_commands(self) -> None:
        marker = self.root / "pwned"
        (self.deploy_dir / ".glean-deploy.conf").write_text(
            f"DEPLOY_VECTOR_BACKEND=pgvector\n"
            f"DEPLOY_ARTICLE_RENDERER=false\n"
            f"DEPLOY_PROJECT_NAME=$(touch {marker})\n",
            encoding="utf-8",
        )
        res = self.run_deploy("show-config")
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        self.assertFalse(marker.exists())

    def test_real_docker_compose_config_validation(self) -> None:
        if not shutil.which("docker"):
            self.skipTest("docker not installed")
        seccomp = self.deploy_dir / "chromium-seccomp.json"
        seccomp.write_text('{"defaultAction":"SCMP_ACT_ERRNO"}\n', encoding="utf-8")
        (self.deploy_dir / ".env").write_text("SECRET_KEY=0123456789abcdef0123456789abcdef\n")

        for backend, sidecar in (
            ("pgvector", "false"),
            ("pgvector", "true"),
            ("milvus", "false"),
            ("milvus", "true"),
        ):
            self.write_plan(
                DEPLOY_VECTOR_BACKEND=backend,
                DEPLOY_ARTICLE_RENDERER=sidecar,
                DEPLOY_CHROMIUM_SECCOMP_PROFILE="chromium-seccomp.json"
                if sidecar == "true"
                else "",
                DEPLOY_IMAGE_TAG="0.3.0",
                DEPLOY_RELEASE_TAG="v0.3.0",
            )
            res = self.run_deploy(
                "compose",
                "config",
                "--services",
                env_extra={"GLEAN_DOCKER_CMD": "docker"},
            )
            self.assertEqual(
                res.returncode,
                0,
                msg=f"backend={backend} sidecar={sidecar}: {res.stdout}{res.stderr}",
            )
            services = set(res.stdout.splitlines())
            self.assertTrue(
                {"postgres", "redis", "backend", "worker", "web", "admin"}.issubset(services)
            )
            if backend == "milvus":
                self.assertIn("milvus", services)
            else:
                self.assertNotIn("milvus", services)
            if sidecar == "true":
                self.assertIn("article-renderer", services)
            else:
                self.assertNotIn("article-renderer", services)

    def test_reconfigure_warns_on_vector_backend_change_and_sidecar_disable(self) -> None:
        seccomp = self.deploy_dir / "chromium-seccomp.json"
        seccomp.write_text("{}\n", encoding="utf-8")
        self.write_plan(
            DEPLOY_VECTOR_BACKEND="milvus",
            DEPLOY_ARTICLE_RENDERER="true",
            DEPLOY_CHROMIUM_SECCOMP_PROFILE="chromium-seccomp.json",
        )
        (self.deploy_dir / ".env").write_text("SECRET_KEY=0123456789abcdef0123456789abcdef\n")

        # Change milvus -> pgvector (confirm 'y'), disable sidecar ('n'), keep channel/ver/env/adv, don't start
        answers = (
            "\n".join(
                [
                    "1",  # pgvector
                    "y",  # confirm vector backend change
                    "n",  # disable sidecar
                    "1",  # stable
                    "1",  # latest
                    "",  # env file
                    "n",  # skip editing .env ports/pass
                    "n",  # skip advanced
                    "n",  # don't start now
                ]
            )
            + "\n"
        )
        res = self.run_deploy("config", stdin=answers)
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        self.assertIn("migrate-to-pgvector.py", res.stderr)
        self.assertIn("--remove-orphans", res.stdout)
        conf = (self.deploy_dir / ".glean-deploy.conf").read_text(encoding="utf-8")
        self.assertIn("DEPLOY_VECTOR_BACKEND=pgvector", conf)
        self.assertIn("DEPLOY_ARTICLE_RENDERER=false", conf)

    def test_standalone_dir_downloads_compose_and_sidecar_overlays(self) -> None:
        standalone = self.root / "standalone"
        standalone.mkdir()
        (standalone / ".glean-deploy.conf").write_text(
            "DEPLOY_VECTOR_BACKEND=pgvector\n"
            "DEPLOY_ARTICLE_RENDERER=false\n"
            "DEPLOY_RELEASE_CHANNEL=stable\n"
            "DEPLOY_RELEASE_TAG=latest\n"
            "DEPLOY_IMAGE_TAG=latest\n"
            "DEPLOY_ENV_FILE=.env\n",
            encoding="utf-8",
        )
        (standalone / ".env").write_text("SECRET_KEY=0123456789abcdef0123456789abcdef\n")

        res = self.run_deploy("-d", str(standalone), "-y", "up")
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        self.assertTrue((standalone / "docker-compose.pgvector.yml").is_file())

        # Enable sidecar in standalone dir without repository source tree -> downloads overlay and starts cleanly
        (standalone / "chromium-seccomp.json").write_text("{}\n", encoding="utf-8")
        (standalone / ".glean-deploy.conf").write_text(
            "DEPLOY_VECTOR_BACKEND=pgvector\n"
            "DEPLOY_ARTICLE_RENDERER=true\n"
            "DEPLOY_CHROMIUM_SECCOMP_PROFILE=chromium-seccomp.json\n"
            "DEPLOY_RELEASE_CHANNEL=stable\n"
            "DEPLOY_RELEASE_TAG=latest\n"
            "DEPLOY_IMAGE_TAG=latest\n"
            "DEPLOY_ENV_FILE=.env\n",
            encoding="utf-8",
        )
        res = self.run_deploy("-d", str(standalone), "-y", "up")
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        self.assertTrue((standalone / "docker-compose.article-renderer.yml").is_file())
        calls = self.read_docker_calls()
        self.assertIn(
            str(standalone / "docker-compose.article-renderer.yml"),
            calls[-1]["args"],
        )
        self.assertEqual(calls[-1]["args"][-2:], ["up", "-d"])

    def test_interactive_main_menu_via_pty(self) -> None:
        self.write_plan(
            DEPLOY_VECTOR_BACKEND="pgvector",
            DEPLOY_ARTICLE_RENDERER="false",
            DEPLOY_RELEASE_TAG="v0.3.0",
            DEPLOY_IMAGE_TAG="0.3.0",
        )
        master_fd, slave_fd = pty.openpty()
        proc = subprocess.Popen(
            ["bash", str(DEPLOY_SCRIPT)],
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            env=self.base_env(),
            close_fds=True,
        )
        os.close(slave_fd)

        output_chunks: list[bytes] = []
        stage = 0
        deadline = time.time() + 10.0
        try:
            while time.time() < deadline:
                rlist, _, _ = select.select([master_fd], [], [], 0.2)
                if rlist:
                    try:
                        chunk = os.read(master_fd, 4096)
                    except OSError:
                        break
                    if not chunk:
                        break
                    output_chunks.append(chunk)
                    joined = b"".join(output_chunks).decode("utf-8", errors="replace")
                    if stage == 0 and "Choose an action" in joined:
                        os.write(master_fd, b"10\n")
                        stage = 1
                    elif (
                        stage == 1
                        and "Glean Deployment Plan" in joined
                        and joined.count("Choose an action") >= 2
                    ):
                        os.write(master_fd, b"0\n")
                        stage = 2
                if proc.poll() is not None:
                    break
            proc.wait(timeout=5)
        finally:
            os.close(master_fd)

        text = b"".join(output_chunks).decode("utf-8", errors="replace")
        self.assertEqual(proc.returncode, 0, msg=text)
        self.assertIn("Glean Deployment Manager", text)
        self.assertIn("Glean Deployment Plan", text)
        self.assertIn("Bye!", text)

    def write_mock_containers(self, containers: list[dict]) -> Path:
        path = self.root / "containers.json"
        path.write_text(json.dumps(containers), encoding="utf-8")
        return path

    def test_adopt_running_pgvector_with_sidecar_and_custom_project(self) -> None:
        seccomp = self.deploy_dir / "chromium-seccomp.json"
        seccomp.write_text('{"defaultAction":"SCMP_ACT_ERRNO"}\n', encoding="utf-8")
        custom_compose = self.deploy_dir / "docker-compose.custom.yml"
        custom_compose.write_text("services: {}\n", encoding="utf-8")
        orig_env = (
            "SECRET_KEY=existing-secret-must-stay-untouched\n"
            f"GLEAN_CHROMIUM_SECCOMP_PROFILE={seccomp}\n"
        )
        (self.deploy_dir / ".env").write_text(orig_env, encoding="utf-8")

        containers_file = self.write_mock_containers(
            [
                {
                    "id": "cid-backend",
                    "name": "glean-backend",
                    "status": "running",
                    "image": "ghcr.io/leslieleung/glean-backend:0.3.1-alpha.6",
                    "env": ["VECTOR_BACKEND=pgvector", "DEBUG=false"],
                    "labels": {
                        "com.docker.compose.project": "myglean",
                        "com.docker.compose.service": "backend",
                        "com.docker.compose.project.working_dir": str(self.deploy_dir),
                        "com.docker.compose.project.config_files": ",".join(
                            [
                                str(self.deploy_dir / "docker-compose.pgvector.yml"),
                                str(self.deploy_dir / "docker-compose.article-renderer.yml"),
                                str(custom_compose),
                            ]
                        ),
                        "com.docker.compose.project.environment_file": str(
                            self.deploy_dir / ".env"
                        ),
                    },
                },
                {
                    "id": "cid-renderer",
                    "name": "myglean-article-renderer-1",
                    "status": "running",
                    "image": "myglean-article-renderer:latest",
                    "security_opt": ['seccomp={"defaultAction":"SCMP_ACT_ERRNO"}'],
                    "labels": {
                        "com.docker.compose.project": "myglean",
                        "com.docker.compose.service": "article-renderer",
                    },
                },
            ]
        )

        # `detect` is read-only
        res = self.run_deploy(
            "detect", env_extra={"MOCK_DOCKER_CONTAINERS_FILE": str(containers_file)}
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        self.assertIn("running Docker Compose deployment", res.stdout)
        self.assertIn("myglean", res.stdout)
        self.assertIn("v0.3.1-alpha.6", res.stdout)
        self.assertFalse((self.deploy_dir / ".glean-deploy.conf").exists())

        # `adopt -y` persists exact deployment without touching .env or restarting containers
        res = self.run_deploy(
            "-y", "adopt", env_extra={"MOCK_DOCKER_CONTAINERS_FILE": str(containers_file)}
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        conf = (self.deploy_dir / ".glean-deploy.conf").read_text(encoding="utf-8")
        self.assertIn("DEPLOY_VECTOR_BACKEND=pgvector", conf)
        self.assertIn("DEPLOY_BASE_COMPOSE_FILE=docker-compose.pgvector.yml", conf)
        self.assertIn("DEPLOY_ARTICLE_RENDERER=true", conf)
        self.assertIn("DEPLOY_CHROMIUM_SECCOMP_PROFILE=chromium-seccomp.json", conf)
        self.assertIn("DEPLOY_PROJECT_NAME=myglean", conf)
        self.assertIn("DEPLOY_EXTRA_COMPOSE_FILES=docker-compose.custom.yml", conf)
        self.assertIn("DEPLOY_RELEASE_TAG=v0.3.1-alpha.6", conf)
        self.assertIn("DEPLOY_IMAGE_TAG=0.3.1-alpha.6", conf)
        self.assertIn("DEPLOY_RELEASE_CHANNEL=prerelease", conf)
        self.assertEqual((self.deploy_dir / ".env").read_text(encoding="utf-8"), orig_env)
        self.assertEqual(self.read_docker_calls(), [])

        # Subsequent `ps` seamlessly targets exact same project and compose files
        res = self.run_deploy("ps")
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        calls = self.read_docker_calls()
        self.assertEqual(len(calls), 1)
        self.assertIn("-p", calls[0]["args"])
        self.assertIn("myglean", calls[0]["args"])
        self.assertIn(str(self.deploy_dir / "docker-compose.pgvector.yml"), calls[0]["args"])
        self.assertIn(
            str(self.deploy_dir / "docker-compose.article-renderer.yml"), calls[0]["args"]
        )
        self.assertIn(str(custom_compose), calls[0]["args"])

    def test_adopt_standalone_pgvector_saved_as_docker_compose_yml(self) -> None:
        standalone = self.root / "standalone-pg"
        standalone.mkdir()
        # Simulate DEPLOY.md Quick Deployment: docker-compose.pgvector.yml saved as docker-compose.yml
        shutil.copy2(REPO_ROOT / "docker-compose.pgvector.yml", standalone / "docker-compose.yml")
        (standalone / ".env").write_text("SECRET_KEY=0123456789abcdef0123456789abcdef\n")

        containers_file = self.write_mock_containers(
            [
                {
                    "id": "cid-backend-standalone",
                    "name": "glean-backend",
                    "status": "running",
                    "image": "ghcr.io/leslieleung/glean-backend:0.3.0",
                    "env": ["VECTOR_BACKEND=pgvector"],
                    "labels": {
                        "com.docker.compose.project": "standalone-pg",
                        "com.docker.compose.service": "backend",
                        "com.docker.compose.project.working_dir": str(standalone),
                        "com.docker.compose.project.config_files": str(
                            standalone / "docker-compose.yml"
                        ),
                    },
                }
            ]
        )

        res = self.run_deploy(
            "-d",
            str(standalone),
            "-y",
            "adopt",
            env_extra={"MOCK_DOCKER_CONTAINERS_FILE": str(containers_file)},
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        conf = (standalone / ".glean-deploy.conf").read_text(encoding="utf-8")
        self.assertIn("DEPLOY_VECTOR_BACKEND=pgvector", conf)
        self.assertIn("DEPLOY_BASE_COMPOSE_FILE=docker-compose.yml", conf)
        self.assertIn("DEPLOY_PROJECT_NAME=standalone-pg", conf)
        self.assertIn("DEPLOY_RELEASE_TAG=v0.3.0", conf)
        self.assertIn("DEPLOY_IMAGE_TAG=0.3.0", conf)

        # Running `up` reuses existing docker-compose.yml and does NOT download a duplicate file
        res = self.run_deploy("-d", str(standalone), "up")
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        self.assertFalse((standalone / "docker-compose.pgvector.yml").exists())
        calls = self.read_docker_calls()
        self.assertIn(str(standalone / "docker-compose.yml"), calls[-1]["args"])

    def test_init_auto_detects_running_milvus_and_adopts_seamlessly(self) -> None:
        containers_file = self.write_mock_containers(
            [
                {
                    "id": "cid-backend-m",
                    "name": "glean-backend",
                    "status": "running",
                    "image": "ghcr.io/leslieleung/glean-backend:0.3.0",
                    "env": ["VECTOR_BACKEND=milvus"],
                    "labels": {
                        "com.docker.compose.project": "glean",
                        "com.docker.compose.service": "backend",
                        "com.docker.compose.project.working_dir": str(self.deploy_dir),
                        "com.docker.compose.project.config_files": str(
                            self.deploy_dir / "docker-compose.yml"
                        ),
                    },
                },
                {
                    "id": "cid-milvus",
                    "name": "glean-milvus",
                    "status": "running",
                    "image": "milvusdb/milvus:v3.0.5",
                    "labels": {
                        "com.docker.compose.project": "glean",
                        "com.docker.compose.service": "milvus",
                    },
                },
            ]
        )

        # Answer "1" to adopt seamlessly
        res = self.run_deploy(
            "init",
            stdin="1\n",
            env_extra={"MOCK_DOCKER_CONTAINERS_FILE": str(containers_file)},
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        self.assertIn("Seamlessly adopted existing deployment", res.stdout)
        conf = (self.deploy_dir / ".glean-deploy.conf").read_text(encoding="utf-8")
        self.assertIn("DEPLOY_VECTOR_BACKEND=milvus", conf)
        self.assertIn("DEPLOY_BASE_COMPOSE_FILE=docker-compose.yml", conf)
        self.assertIn("DEPLOY_IMAGE_TAG=0.3.0", conf)
        self.assertEqual(self.read_docker_calls(), [])

    def test_adopt_from_local_files_when_no_containers_present(self) -> None:
        standalone = self.root / "files-only"
        standalone.mkdir()
        shutil.copy2(REPO_ROOT / "docker-compose.pgvector.yml", standalone / "docker-compose.yml")
        (standalone / ".env").write_text(
            "IMAGE_TAG=0.2.7\nGLEAN_CHROMIUM_SECCOMP_PROFILE=chromium-seccomp.json\n",
            encoding="utf-8",
        )

        res = self.run_deploy("-d", str(standalone), "-y", "adopt")
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        conf = (standalone / ".glean-deploy.conf").read_text(encoding="utf-8")
        self.assertIn("DEPLOY_VECTOR_BACKEND=pgvector", conf)
        self.assertIn("DEPLOY_BASE_COMPOSE_FILE=docker-compose.yml", conf)
        self.assertIn("DEPLOY_ARTICLE_RENDERER=true", conf)
        self.assertIn("DEPLOY_RELEASE_TAG=v0.2.7", conf)
        self.assertIn("DEPLOY_IMAGE_TAG=0.2.7", conf)

    def test_adopt_cross_directory_guard(self) -> None:
        other_dir = self.root / "other-deploy"
        other_dir.mkdir()
        containers_file = self.write_mock_containers(
            [
                {
                    "id": "cid-other",
                    "name": "glean-backend",
                    "status": "running",
                    "image": "ghcr.io/leslieleung/glean-backend:latest",
                    "env": ["VECTOR_BACKEND=pgvector"],
                    "labels": {
                        "com.docker.compose.project": "other",
                        "com.docker.compose.service": "backend",
                        "com.docker.compose.project.working_dir": str(other_dir),
                        "com.docker.compose.project.config_files": str(
                            other_dir / "docker-compose.pgvector.yml"
                        ),
                    },
                }
            ]
        )

        # User declines switching target dir -> aborts cleanly without writing config in wrong dir
        res = self.run_deploy(
            "adopt",
            stdin="n\n",
            env_extra={"MOCK_DOCKER_CONTAINERS_FILE": str(containers_file)},
        )
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("Aborted cross-directory adoption", res.stderr)
        self.assertFalse((self.deploy_dir / ".glean-deploy.conf").exists())
        self.assertFalse((other_dir / ".glean-deploy.conf").exists())

    def test_reconfigure_preserves_default_postgres_password(self) -> None:
        self.write_plan(
            DEPLOY_VECTOR_BACKEND="pgvector",
            DEPLOY_ARTICLE_RENDERER="false",
        )
        (self.deploy_dir / ".env").write_text(
            "SECRET_KEY=0123456789abcdef0123456789abcdef\n"
            "POSTGRES_PASSWORD=glean\n"
            "WEB_PORT=80\n"
            "ADMIN_PORT=3001\n",
            encoding="utf-8",
        )

        # Run `config`, opt in to configuring env ('y'), change WEB_PORT to 8081,
        # keep ADMIN_PORT default, skip CREATE_ADMIN ('n'), skip advanced ('n'), don't start ('n').
        # Note: must NOT prompt to regenerate POSTGRES_PASSWORD!
        answers = (
            "\n".join(
                [
                    "1",  # pgvector
                    "n",  # sidecar
                    "1",  # stable
                    "1",  # latest
                    "",  # env file (.env)
                    "y",  # configure ports / admin bootstrap
                    "8081",  # WEB_PORT
                    "",  # ADMIN_PORT
                    "n",  # CREATE_ADMIN
                    "n",  # advanced
                    "n",  # start now
                ]
            )
            + "\n"
        )
        res = self.run_deploy("config", stdin=answers)
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        self.assertIn("Preserving existing POSTGRES_PASSWORD", res.stdout)
        env_text = (self.deploy_dir / ".env").read_text(encoding="utf-8")
        self.assertIn("POSTGRES_PASSWORD=glean", env_text)
        self.assertIn("WEB_PORT=8081", env_text)

    def test_init_preserves_postgres_password_when_existing_volume_detected(self) -> None:
        # Simulate an existing postgres_data volume with no .env created yet
        volumes_file = self.root / "volumes.json"
        volumes_file.write_text(
            json.dumps(
                [
                    {
                        "name": f"{self.deploy_dir.name}_postgres_data",
                        "labels": {
                            "com.docker.compose.project": self.deploy_dir.name,
                            "com.docker.compose.volume": "postgres_data",
                        },
                    }
                ]
            ),
            encoding="utf-8",
        )

        # Fresh `init` without .env, but existing volume -> must NOT prompt/overwrite POSTGRES_PASSWORD
        answers = (
            "\n".join(
                [
                    "1",  # pgvector
                    "n",  # sidecar
                    "1",  # stable
                    "1",  # latest
                    "",  # env file (.env)
                    "",  # WEB_PORT default
                    "",  # ADMIN_PORT default
                    "n",  # CREATE_ADMIN
                    "n",  # advanced
                    "n",  # start now
                ]
            )
            + "\n"
        )
        res = self.run_deploy(
            "init",
            stdin=answers,
            env_extra={"MOCK_DOCKER_VOLUMES_FILE": str(volumes_file)},
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        self.assertIn("Preserving existing POSTGRES_PASSWORD", res.stdout)
        env_text = (self.deploy_dir / ".env").read_text(encoding="utf-8")
        self.assertIn("POSTGRES_PASSWORD=glean", env_text)

    def test_adopt_preserves_multiple_env_files_in_order(self) -> None:
        seccomp = self.deploy_dir / "chromium-seccomp.json"
        seccomp.write_text('{"defaultAction":"SCMP_ACT_ERRNO"}\n', encoding="utf-8")
        base_env = self.deploy_dir / ".env"
        prod_env = self.deploy_dir / ".env.production"
        base_env_orig = (
            "SECRET_KEY=\n"
            "POSTGRES_PASSWORD=base-pass\n"
            "IMAGE_TAG=0.2.7\n"
            "GLEAN_CHROMIUM_SECCOMP_PROFILE=stale-seccomp.json\n"
        )
        prod_env_orig = (
            "SECRET_KEY=prod-secret-0123456789abcdef0123456789abcdef\n"
            "POSTGRES_PASSWORD=prod-pass\n"
            "IMAGE_TAG=0.3.0\n"
            f"GLEAN_CHROMIUM_SECCOMP_PROFILE={seccomp}\n"
        )
        base_env.write_text(base_env_orig, encoding="utf-8")
        prod_env.write_text(prod_env_orig, encoding="utf-8")

        containers_file = self.write_mock_containers(
            [
                {
                    "id": "cid-backend-multi-env",
                    "name": "glean-backend",
                    "status": "running",
                    "image": "ghcr.io/leslieleung/glean-backend:0.3.0",
                    "env": ["VECTOR_BACKEND=pgvector"],
                    "labels": {
                        "com.docker.compose.project": "prodglean",
                        "com.docker.compose.service": "backend",
                        "com.docker.compose.project.working_dir": str(self.deploy_dir),
                        "com.docker.compose.project.config_files": ",".join(
                            [
                                str(self.deploy_dir / "docker-compose.pgvector.yml"),
                                str(self.deploy_dir / "docker-compose.article-renderer.yml"),
                            ]
                        ),
                        "com.docker.compose.project.environment_file": f"{base_env},{prod_env}",
                    },
                },
                {
                    "id": "cid-renderer-multi-env",
                    "name": "prodglean-article-renderer-1",
                    "status": "running",
                    "image": "prodglean-article-renderer:latest",
                    "labels": {
                        "com.docker.compose.project": "prodglean",
                        "com.docker.compose.service": "article-renderer",
                    },
                },
            ]
        )

        # Adopt must preserve both env files in exact order and resolve effective values from later file
        res = self.run_deploy(
            "-y", "adopt", env_extra={"MOCK_DOCKER_CONTAINERS_FILE": str(containers_file)}
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        conf = (self.deploy_dir / ".glean-deploy.conf").read_text(encoding="utf-8")
        self.assertIn("DEPLOY_ENV_FILE=.env,.env.production", conf)
        self.assertIn("DEPLOY_CHROMIUM_SECCOMP_PROFILE=chromium-seccomp.json", conf)

        # `up` must pass both --env-file flags in order and see SECRET_KEY from .env.production
        res = self.run_deploy("up")
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        self.assertEqual(base_env.read_text(encoding="utf-8"), base_env_orig)
        self.assertEqual(prod_env.read_text(encoding="utf-8"), prod_env_orig)
        calls = self.read_docker_calls()
        self.assertEqual(len(calls), 1)
        args = calls[0]["args"]
        env_flag_values = [args[i + 1] for i, a in enumerate(args) if a == "--env-file"]
        self.assertEqual(env_flag_values, [str(base_env), str(prod_env)])

        # Switching version updates the highest-precedence (last) env file so overrides take effect
        res = self.run_deploy("version", "v0.3.1-alpha.6", "--no-apply")
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        self.assertIn("IMAGE_TAG=0.3.1-alpha.6", prod_env.read_text(encoding="utf-8"))
        self.assertEqual(base_env.read_text(encoding="utf-8"), base_env_orig)

        # Real docker compose config honors multi --env-file precedence
        if shutil.which("docker"):
            real = self.run_deploy(
                "compose",
                "config",
                env_extra={"GLEAN_DOCKER_CMD": "docker"},
            )
            self.assertEqual(real.returncode, 0, msg=real.stdout + real.stderr)
            self.assertIn("prod-pass", real.stdout)
            self.assertIn("prod-secret-0123456789abcdef0123456789abcdef", real.stdout)

    def test_init_customize_cross_directory_switches_or_aborts(self) -> None:
        other_dir = self.root / "other-custom"
        other_dir.mkdir()
        shutil.copy2(
            REPO_ROOT / "docker-compose.pgvector.yml", other_dir / "docker-compose.pgvector.yml"
        )
        (other_dir / ".env").write_text(
            "SECRET_KEY=other-dir-secret-0123456789abcdef\nPOSTGRES_PASSWORD=other-db-pass\n",
            encoding="utf-8",
        )

        containers_file = self.write_mock_containers(
            [
                {
                    "id": "cid-other-custom",
                    "name": "glean-backend",
                    "status": "running",
                    "image": "ghcr.io/leslieleung/glean-backend:0.3.0",
                    "env": ["VECTOR_BACKEND=pgvector"],
                    "labels": {
                        "com.docker.compose.project": "otherproj",
                        "com.docker.compose.service": "backend",
                        "com.docker.compose.project.working_dir": str(other_dir),
                        "com.docker.compose.project.config_files": str(
                            other_dir / "docker-compose.pgvector.yml"
                        ),
                        "com.docker.compose.project.environment_file": str(other_dir / ".env"),
                    },
                }
            ]
        )

        # 1. Option 2 + decline directory switch -> aborts without writing to either directory
        res = self.run_deploy(
            "init",
            stdin="2\nn\n",
            env_extra={"MOCK_DOCKER_CONTAINERS_FILE": str(containers_file)},
        )
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("Aborted cross-directory customization", res.stderr)
        self.assertFalse((self.deploy_dir / ".glean-deploy.conf").exists())
        self.assertFalse((self.deploy_dir / ".env").exists())
        self.assertFalse((other_dir / ".glean-deploy.conf").exists())

        # 2. Option 2 + confirm directory switch -> customizes and saves in other_dir, leaving self.deploy_dir untouched
        answers = (
            "\n".join(
                [
                    "2",  # customize detected settings
                    "y",  # switch target dir to other_dir
                    "1",  # pgvector
                    "n",  # sidecar
                    "1",  # stable
                    "3",  # keep specific version
                    "",  # keep v0.3.0
                    "",  # keep .env
                    "n",  # skip editing ports/admin
                    "n",  # skip advanced
                    "n",  # don't start now
                ]
            )
            + "\n"
        )
        res = self.run_deploy(
            "init",
            stdin=answers,
            env_extra={"MOCK_DOCKER_CONTAINERS_FILE": str(containers_file)},
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        self.assertFalse((self.deploy_dir / ".glean-deploy.conf").exists())
        self.assertFalse((self.deploy_dir / ".env").exists())
        conf = (other_dir / ".glean-deploy.conf").read_text(encoding="utf-8")
        self.assertIn("DEPLOY_PROJECT_NAME=otherproj", conf)
        self.assertIn("DEPLOY_RELEASE_TAG=v0.3.0", conf)
        other_env = (other_dir / ".env").read_text(encoding="utf-8")
        self.assertIn("SECRET_KEY=other-dir-secret-0123456789abcdef", other_env)
        self.assertIn("POSTGRES_PASSWORD=other-db-pass", other_env)

    def make_mock_docker_config(self) -> Path:
        cfg_dir = self.root / "docker-cfg"
        (cfg_dir / "contexts").mkdir(parents=True)
        (cfg_dir / "cli-plugins").mkdir(parents=True)
        (cfg_dir / "contexts" / "meta.json").write_text('{"Name":"orbstack"}\n', encoding="utf-8")
        (cfg_dir / "cli-plugins" / "docker-compose").write_text("#!/bin/sh\n", encoding="utf-8")
        (cfg_dir / "config.json").write_text(
            json.dumps(
                {
                    "credsStore": "osxkeychain",
                    "credHelpers": {"ghcr.io": "osxkeychain"},
                    "auths": {"ghcr.io": {}},
                    "currentContext": "orbstack",
                    "cliPluginsExtraDirs": ["/opt/homebrew/lib/docker/cli-plugins"],
                }
            )
            + "\n",
            encoding="utf-8",
        )
        return cfg_dir

    def test_pull_retries_anonymously_on_macos_keychain_error(self) -> None:
        self.write_plan(DEPLOY_VECTOR_BACKEND="pgvector", DEPLOY_ARTICLE_RENDERER="false")
        (self.deploy_dir / ".env").write_text("SECRET_KEY=0123456789abcdef0123456789abcdef\n")
        cfg_dir = self.make_mock_docker_config()
        orig_cfg_text = (cfg_dir / "config.json").read_text(encoding="utf-8")

        res = self.run_deploy(
            "pull",
            env_extra={
                "DOCKER_CONFIG": str(cfg_dir),
                "MOCK_FAIL_WITH_KEYCHAIN_IF_CREDS_STORE": "1",
            },
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        self.assertIn("security -v unlock-keychain", res.stdout)
        self.assertIn("Completed using anonymous Docker registry config", res.stdout)

        calls = self.read_docker_calls()
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0]["DOCKER_CONFIG"], str(cfg_dir))
        self.assertNotEqual(calls[1]["DOCKER_CONFIG"], str(cfg_dir))

        sanitized = calls[1]["docker_cfg_json"]
        self.assertNotIn("credsStore", sanitized)
        self.assertNotIn("credHelpers", sanitized)
        self.assertEqual(sanitized["auths"], {"anonymous.invalid": {}})
        self.assertEqual(sanitized["currentContext"], "orbstack")
        self.assertEqual(sanitized["cliPluginsExtraDirs"], ["/opt/homebrew/lib/docker/cli-plugins"])
        self.assertTrue(calls[1]["has_contexts"])
        self.assertTrue(calls[1]["has_cli_plugins"])

        # Original Docker config untouched and temporary config cleaned up on exit
        self.assertEqual((cfg_dir / "config.json").read_text(encoding="utf-8"), orig_cfg_text)
        self.assertFalse(Path(calls[1]["DOCKER_CONFIG"]).exists())

    def test_anonymous_docker_config_resolves_relative_docker_config_dir(self) -> None:
        self.write_plan(DEPLOY_VECTOR_BACKEND="pgvector", DEPLOY_ARTICLE_RENDERER="false")
        (self.deploy_dir / ".env").write_text("SECRET_KEY=0123456789abcdef0123456789abcdef\n")
        cfg_dir = self.make_mock_docker_config()
        rel_cfg = cfg_dir.name  # relative to self.root

        res = self.run_deploy(
            "--anonymous",
            "pull",
            cwd=self.root,
            env_extra={
                "DOCKER_CONFIG": rel_cfg,
                "MOCK_FAIL_WITH_KEYCHAIN_IF_CREDS_STORE": "1",
            },
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        calls = self.read_docker_calls()
        self.assertEqual(len(calls), 1)
        self.assertTrue(calls[0]["has_contexts"])
        self.assertTrue(calls[0]["has_cli_plugins"])
        self.assertEqual(calls[0]["docker_cfg_json"]["currentContext"], "orbstack")
        self.assertEqual(calls[0]["docker_cfg_json"]["auths"], {"anonymous.invalid": {}})

        # Also verify the python3 fallback path (without jq) sets auths placeholder & preserves context
        no_jq_dir = self.root / "no-jq-anon"
        no_jq_dir.mkdir()
        for tool in (
            "bash",
            "python3",
            "grep",
            "awk",
            "tr",
            "mktemp",
            "mkfifo",
            "tee",
            "ln",
            "mv",
            "rm",
            "cp",
            "chmod",
            "dirname",
            "basename",
            "env",
            "head",
            "mkdir",
        ):
            found = shutil.which(tool)
            if found:
                os.symlink(found, no_jq_dir / tool)

        self.docker_log.unlink(missing_ok=True)
        res = self.run_deploy(
            "--anonymous",
            "pull",
            cwd=self.root,
            env_extra={
                "PATH": str(no_jq_dir),
                "DOCKER_CONFIG": rel_cfg,
                "MOCK_FAIL_WITH_KEYCHAIN_IF_CREDS_STORE": "1",
            },
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        calls = self.read_docker_calls()
        self.assertEqual(len(calls), 1)
        self.assertTrue(calls[0]["has_contexts"])
        self.assertTrue(calls[0]["has_cli_plugins"])
        self.assertEqual(calls[0]["docker_cfg_json"]["auths"], {"anonymous.invalid": {}})
        self.assertEqual(calls[0]["docker_cfg_json"]["currentContext"], "orbstack")

    def test_version_apply_reuses_anonymous_fallback_and_anonymous_flag(self) -> None:
        self.write_plan(
            DEPLOY_VECTOR_BACKEND="pgvector",
            DEPLOY_ARTICLE_RENDERER="false",
            DEPLOY_RELEASE_TAG="v0.2.7",
            DEPLOY_IMAGE_TAG="0.2.7",
        )
        (self.deploy_dir / ".env").write_text("SECRET_KEY=0123456789abcdef0123456789abcdef\n")
        cfg_dir = self.make_mock_docker_config()

        # pull fails once -> retries anonymously -> subsequent up reuses anonymous config immediately
        res = self.run_deploy(
            "version",
            "v0.3.0",
            "--apply",
            env_extra={
                "DOCKER_CONFIG": str(cfg_dir),
                "MOCK_FAIL_WITH_KEYCHAIN_IF_CREDS_STORE": "1",
            },
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        calls = self.read_docker_calls()
        self.assertEqual(len(calls), 3)
        self.assertEqual(calls[0]["args"][-1], "pull")
        self.assertEqual(calls[1]["args"][-1], "pull")
        self.assertEqual(calls[2]["args"][-2:], ["up", "-d"])
        self.assertEqual(calls[1]["DOCKER_CONFIG"], calls[2]["DOCKER_CONFIG"])

        # Explicit --anonymous flag succeeds on the first attempt
        self.docker_log.unlink(missing_ok=True)
        res = self.run_deploy(
            "--anonymous",
            "up",
            env_extra={
                "DOCKER_CONFIG": str(cfg_dir),
                "MOCK_FAIL_WITH_KEYCHAIN_IF_CREDS_STORE": "1",
            },
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        calls = self.read_docker_calls()
        self.assertEqual(len(calls), 1)
        self.assertNotIn("credsStore", calls[0]["docker_cfg_json"])

    def test_non_credential_pull_error_does_not_retry(self) -> None:
        self.write_plan(DEPLOY_VECTOR_BACKEND="pgvector", DEPLOY_ARTICLE_RENDERER="false")
        (self.deploy_dir / ".env").write_text("SECRET_KEY=0123456789abcdef0123456789abcdef\n")

        res = self.run_deploy("pull", env_extra={"MOCK_FAIL_GENERIC_ERROR": "1"})
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("i/o timeout", res.stderr)
        self.assertEqual(len(self.read_docker_calls()), 1)

    def test_anonymous_mode_requires_json_parser_for_existing_docker_config(self) -> None:
        self.write_plan(DEPLOY_VECTOR_BACKEND="pgvector", DEPLOY_ARTICLE_RENDERER="false")
        (self.deploy_dir / ".env").write_text("SECRET_KEY=0123456789abcdef0123456789abcdef\n")
        cfg_dir = self.make_mock_docker_config()

        # Build a restricted PATH with neither jq nor python3
        no_parser_dir = self.root / "no-parser-bin"
        no_parser_dir.mkdir()
        for tool in (
            "bash",
            "grep",
            "awk",
            "tr",
            "mktemp",
            "mkfifo",
            "tee",
            "ln",
            "mv",
            "rm",
            "cp",
            "chmod",
            "dirname",
            "basename",
            "env",
            "head",
            "mkdir",
        ):
            found = shutil.which(tool)
            if found:
                os.symlink(found, no_parser_dir / tool)

        # 1. Explicit --anonymous with existing config.json fails safely without invoking compose
        res = self.run_deploy(
            "--anonymous",
            "pull",
            env_extra={"PATH": str(no_parser_dir), "DOCKER_CONFIG": str(cfg_dir)},
        )
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("without 'jq' or 'python3'", res.stderr)
        self.assertEqual(self.read_docker_calls(), [])

        # 2. Automatic retry on keychain error refuses to retry without parser (1 failed call only)
        res = self.run_deploy(
            "pull",
            env_extra={
                "PATH": str(no_parser_dir),
                "DOCKER_CONFIG": str(cfg_dir),
                "MOCK_FAIL_WITH_KEYCHAIN_IF_CREDS_STORE": "1",
            },
        )
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("without 'jq' or 'python3'", res.stderr)
        self.assertEqual(len(self.read_docker_calls()), 1)

        # 3. Malformed existing config.json is refused rather than silently discarding settings
        bad_cfg_dir = self.root / "bad-docker-cfg"
        bad_cfg_dir.mkdir()
        (bad_cfg_dir / "config.json").write_text("{not valid json", encoding="utf-8")
        self.docker_log.unlink(missing_ok=True)
        res = self.run_deploy(
            "--anonymous",
            "pull",
            env_extra={"DOCKER_CONFIG": str(bad_cfg_dir)},
        )
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("Failed to parse existing", res.stderr)
        self.assertEqual(self.read_docker_calls(), [])

        # 4. Missing config.json (no existing settings to discard) still works without jq/python3
        empty_cfg_dir = self.root / "empty-docker-cfg"
        empty_cfg_dir.mkdir()
        res = self.run_deploy(
            "--anonymous",
            "pull",
            env_extra={
                "PATH": str(no_parser_dir),
                "DOCKER_CONFIG": str(empty_cfg_dir),
                "MOCK_FAIL_WITH_KEYCHAIN_IF_CREDS_STORE": "1",
            },
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        calls = self.read_docker_calls()
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["docker_cfg_json"], {"auths": {"anonymous.invalid": {}}})

    def test_compose_command_failure_reports_error_and_handles_logs_sigint(self) -> None:
        self.write_plan(DEPLOY_VECTOR_BACKEND="pgvector", DEPLOY_ARTICLE_RENDERER="false")
        (self.deploy_dir / ".env").write_text("SECRET_KEY=0123456789abcdef0123456789abcdef\n")

        # Detached up failure reports clear [ERR] message with subcommand and exit code
        res = self.run_deploy(
            "up",
            env_extra={
                "MOCK_FAIL_GENERIC_ERROR": "1",
                "MOCK_FAIL_MESSAGE": "Error response from daemon: bind-mount /proc/123/ns/net: no such file or directory",
            },
        )
        self.assertEqual(res.returncode, 1)
        self.assertIn("bind-mount /proc/123/ns/net", res.stderr)
        self.assertIn("[ERR]", res.stderr)
        self.assertIn("Docker Compose 'up' failed (exit code 1)", res.stderr)

        # Direct compose wrapper (down) also reports failure clearly
        res = self.run_deploy(
            "down",
            env_extra={"MOCK_FAIL_GENERIC_ERROR": "1", "MOCK_EXIT_CODE": "2"},
        )
        self.assertEqual(res.returncode, 2)
        self.assertIn("[ERR]", res.stderr)
        self.assertIn("Docker Compose 'down' failed (exit code 2)", res.stderr)

        # Ctrl-C (exit 130) during logs is treated as normal exit without [ERR]
        res = self.run_deploy(
            "logs",
            env_extra={
                "MOCK_FAIL_SUBCOMMAND": "logs",
                "MOCK_EXIT_CODE": "130",
                "MOCK_FAIL_MESSAGE": "",
            },
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        self.assertNotIn("[ERR]", res.stderr)

        # Real error during logs still reports failure
        res = self.run_deploy(
            "logs",
            env_extra={"MOCK_FAIL_SUBCOMMAND": "logs", "MOCK_EXIT_CODE": "1"},
        )
        self.assertEqual(res.returncode, 1)
        self.assertIn("Docker Compose 'logs' failed (exit code 1)", res.stderr)

    def test_interactive_menu_reports_compose_failure_via_pty(self) -> None:
        self.write_plan(
            DEPLOY_VECTOR_BACKEND="pgvector",
            DEPLOY_ARTICLE_RENDERER="false",
            DEPLOY_RELEASE_TAG="v0.3.0",
            DEPLOY_IMAGE_TAG="0.3.0",
        )
        (self.deploy_dir / ".env").write_text("SECRET_KEY=0123456789abcdef0123456789abcdef\n")

        env = self.base_env()
        env["MOCK_FAIL_GENERIC_ERROR"] = "1"
        env["MOCK_FAIL_MESSAGE"] = (
            "Error response from daemon: bind-mount /proc/1486823/ns/net: no such file or directory"
        )

        master_fd, slave_fd = pty.openpty()
        proc = subprocess.Popen(
            ["bash", str(DEPLOY_SCRIPT)],
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            env=env,
            close_fds=True,
        )
        os.close(slave_fd)

        output_chunks: list[bytes] = []
        stage = 0
        deadline = time.time() + 10.0
        try:
            while time.time() < deadline:
                rlist, _, _ = select.select([master_fd], [], [], 0.2)
                if rlist:
                    try:
                        chunk = os.read(master_fd, 4096)
                    except OSError:
                        break
                    if not chunk:
                        break
                    output_chunks.append(chunk)
                    joined = b"".join(output_chunks).decode("utf-8", errors="replace")
                    if stage == 0 and "Choose an action" in joined:
                        os.write(master_fd, b"1\n")
                        stage = 1
                    elif stage == 1 and joined.count("Choose an action") >= 2:
                        os.write(master_fd, b"0\n")
                        stage = 2
                if proc.poll() is not None:
                    break
            proc.wait(timeout=5)
        finally:
            os.close(master_fd)

        text = b"".join(output_chunks).decode("utf-8", errors="replace")
        self.assertEqual(proc.returncode, 0, msg=text)
        self.assertIn("bind-mount /proc/1486823/ns/net", text)
        self.assertIn("Docker Compose 'up' failed (exit code 1)", text)
        self.assertIn(
            "Action 'Start / recreate services (up -d)' did not complete (exit code 1); returning to menu.",
            text,
        )
        self.assertIn("Bye!", text)

    def test_interactive_version_apply_stops_on_pull_failure_and_cancel_stays_in_menu(
        self,
    ) -> None:
        self.write_plan(
            DEPLOY_VECTOR_BACKEND="pgvector",
            DEPLOY_ARTICLE_RENDERER="false",
            DEPLOY_RELEASE_TAG="v0.2.7",
            DEPLOY_IMAGE_TAG="0.2.7",
        )
        (self.deploy_dir / ".env").write_text("SECRET_KEY=0123456789abcdef0123456789abcdef\n")

        env = self.base_env()
        env["MOCK_FAIL_SUBCOMMAND"] = "pull"

        master_fd, slave_fd = pty.openpty()
        proc = subprocess.Popen(
            ["bash", str(DEPLOY_SCRIPT)],
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            env=env,
            close_fds=True,
        )
        os.close(slave_fd)

        output_chunks: list[bytes] = []
        stage = 0
        deadline = time.time() + 15.0
        try:
            while time.time() < deadline:
                rlist, _, _ = select.select([master_fd], [], [], 0.2)
                if rlist:
                    try:
                        chunk = os.read(master_fd, 4096)
                    except OSError:
                        break
                    if not chunk:
                        break
                    output_chunks.append(chunk)
                    joined = b"".join(output_chunks).decode("utf-8", errors="replace")
                    if stage == 0 and "Choose an action" in joined:
                        # 1. Open version selector and press q to cancel -> must stay in menu without error
                        os.write(master_fd, b"8\n")
                        stage = 1
                    elif stage == 1 and "Select version number" in joined:
                        os.write(master_fd, b"q\n")
                        stage = 2
                    elif stage == 2 and joined.count("Choose an action") >= 2:
                        # 2. Open version selector again, pick v0.3.0 ([2]), confirm apply -> pull fails & up skipped
                        os.write(master_fd, b"8\n")
                        stage = 3
                    elif stage == 3 and joined.count("Select version number") >= 2:
                        os.write(master_fd, b"2\n")
                        stage = 4
                    elif stage == 4 and "Pull new images and restart services now?" in joined:
                        os.write(master_fd, b"y\n")
                        stage = 5
                    elif stage == 5 and joined.count("Choose an action") >= 3:
                        os.write(master_fd, b"0\n")
                        stage = 6
                if proc.poll() is not None:
                    break
            proc.wait(timeout=5)
        finally:
            os.close(master_fd)

        text = b"".join(output_chunks).decode("utf-8", errors="replace")
        self.assertEqual(proc.returncode, 0, msg=text)
        self.assertIn("Cancelled.", text)
        self.assertIn("Docker Compose 'pull' failed (exit code 1)", text)
        self.assertIn("Skipping service startup because image pull failed.", text)
        self.assertIn(
            "Action 'Change deployment version (version)' did not complete (exit code 1); returning to menu.",
            text,
        )
        self.assertIn("Bye!", text)

        # Crucially, 'up' was NOT invoked after 'pull' failed even inside interactive menu
        calls = self.read_docker_calls()
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["args"][-1], "pull")

    def run_menu_and_exit_via_pty(self, env_extra: dict[str, str] | None = None) -> str:
        env = self.base_env()
        env["NO_COLOR"] = "1"
        if env_extra:
            env.update(env_extra)

        master_fd, slave_fd = pty.openpty()
        proc = subprocess.Popen(
            ["bash", str(DEPLOY_SCRIPT)],
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            env=env,
            close_fds=True,
        )
        os.close(slave_fd)

        output_chunks: list[bytes] = []
        sent_exit = False
        deadline = time.time() + 10.0
        try:
            while time.time() < deadline:
                rlist, _, _ = select.select([master_fd], [], [], 0.2)
                if rlist:
                    try:
                        chunk = os.read(master_fd, 4096)
                    except OSError:
                        break
                    if not chunk:
                        break
                    output_chunks.append(chunk)
                    joined = b"".join(output_chunks).decode("utf-8", errors="replace")
                    if not sent_exit and "Choose an action" in joined:
                        os.write(master_fd, b"0\n")
                        sent_exit = True
                if proc.poll() is not None:
                    break
            proc.wait(timeout=5)
        finally:
            os.close(master_fd)

        text = b"".join(output_chunks).decode("utf-8", errors="replace")
        self.assertEqual(proc.returncode, 0, msg=text)
        return text

    def test_interactive_menu_displays_service_status_states(self) -> None:
        seccomp = self.deploy_dir / "chromium-seccomp.json"
        seccomp.write_text("{}\n", encoding="utf-8")
        self.write_plan(
            DEPLOY_VECTOR_BACKEND="pgvector",
            DEPLOY_ARTICLE_RENDERER="true",
            DEPLOY_CHROMIUM_SECCOMP_PROFILE="chromium-seccomp.json",
            DEPLOY_RELEASE_TAG="v0.3.1-alpha.7",
            DEPLOY_IMAGE_TAG="0.3.1-alpha.7",
        )
        (self.deploy_dir / ".env").write_text("SECRET_KEY=0123456789abcdef0123456789abcdef\n")

        # 1. Stopped (no containers created yet)
        text = self.run_menu_and_exit_via_pty()
        self.assertIn("Status: Stopped (0/7 running)", text)
        self.assertNotIn("Services:", text)

        # 2. All 7 services running / healthy
        all_up_file = self.write_mock_containers(
            [
                {
                    "id": "c-pg",
                    "labels": {"com.docker.compose.service": "postgres"},
                    "status": "running",
                    "health": "healthy",
                },
                {
                    "id": "c-redis",
                    "labels": {"com.docker.compose.service": "redis"},
                    "status": "running",
                    "health": "healthy",
                },
                {
                    "id": "c-backend",
                    "labels": {"com.docker.compose.service": "backend"},
                    "status": "running",
                },
                {
                    "id": "c-web",
                    "labels": {"com.docker.compose.service": "web"},
                    "status": "running",
                },
                {
                    "id": "c-worker",
                    "labels": {"com.docker.compose.service": "worker"},
                    "status": "running",
                },
                {
                    "id": "c-admin",
                    "labels": {"com.docker.compose.service": "admin"},
                    "status": "running",
                },
                {
                    "id": "c-renderer",
                    "labels": {"com.docker.compose.service": "article-renderer"},
                    "status": "running",
                },
            ]
        )
        text = self.run_menu_and_exit_via_pty({"MOCK_DOCKER_CONTAINERS_FILE": str(all_up_file)})
        self.assertIn("Status: Running (7/7 running)", text)
        self.assertIn(
            "Services: postgres(healthy) redis(healthy) backend(up) worker(up) web(up) admin(up) article-renderer(up)",
            text,
        )

        # 3. Starting (all running, one healthcheck still starting)
        starting_file = self.write_mock_containers(
            [
                {
                    "id": "c-pg",
                    "labels": {"com.docker.compose.service": "postgres"},
                    "status": "running",
                    "health": "healthy",
                },
                {
                    "id": "c-redis",
                    "labels": {"com.docker.compose.service": "redis"},
                    "status": "running",
                    "health": "healthy",
                },
                {
                    "id": "c-backend",
                    "labels": {"com.docker.compose.service": "backend"},
                    "status": "running",
                    "health": "starting",
                },
                {
                    "id": "c-worker",
                    "labels": {"com.docker.compose.service": "worker"},
                    "status": "running",
                },
                {
                    "id": "c-web",
                    "labels": {"com.docker.compose.service": "web"},
                    "status": "running",
                },
                {
                    "id": "c-admin",
                    "labels": {"com.docker.compose.service": "admin"},
                    "status": "running",
                },
                {
                    "id": "c-renderer",
                    "labels": {"com.docker.compose.service": "article-renderer"},
                    "status": "running",
                },
            ]
        )
        text = self.run_menu_and_exit_via_pty({"MOCK_DOCKER_CONTAINERS_FILE": str(starting_file)})
        self.assertIn("Status: Starting (7/7 running, 1 starting)", text)
        self.assertIn("backend(starting)", text)

        # 4. Degraded (article-renderer failed to start / created, backend unhealthy)
        degraded_file = self.write_mock_containers(
            [
                {
                    "id": "c-pg",
                    "labels": {"com.docker.compose.service": "postgres"},
                    "status": "running",
                    "health": "healthy",
                },
                {
                    "id": "c-redis",
                    "labels": {"com.docker.compose.service": "redis"},
                    "status": "running",
                    "health": "healthy",
                },
                {
                    "id": "c-backend",
                    "labels": {"com.docker.compose.service": "backend"},
                    "status": "running",
                    "health": "unhealthy",
                },
                {
                    "id": "c-web",
                    "labels": {"com.docker.compose.service": "web"},
                    "status": "running",
                },
                {
                    "id": "c-worker",
                    "labels": {"com.docker.compose.service": "worker"},
                    "status": "running",
                },
                {
                    "id": "c-admin",
                    "labels": {"com.docker.compose.service": "admin"},
                    "status": "running",
                },
                {
                    "id": "c-renderer",
                    "labels": {"com.docker.compose.service": "article-renderer"},
                    "status": "created",
                },
            ]
        )
        text = self.run_menu_and_exit_via_pty({"MOCK_DOCKER_CONTAINERS_FILE": str(degraded_file)})
        self.assertIn("Status: Degraded (6/7 running, 1 unhealthy)", text)
        self.assertIn("backend(unhealthy)", text)
        self.assertIn("article-renderer(created)", text)

        # 5. Docker daemon unreachable -> graceful Unavailable status without crashing menu
        text = self.run_menu_and_exit_via_pty({"MOCK_FAIL_STATUS_QUERY": "1"})
        self.assertIn("Status: Unavailable (cannot query Docker daemon)", text)

    def test_up_aborts_when_env_secret_write_fails(self) -> None:
        self.write_plan(DEPLOY_VECTOR_BACKEND="pgvector", DEPLOY_ARTICLE_RENDERER="false")
        (self.deploy_dir / ".env").write_text("SECRET_KEY=\nDEBUG=false\n", encoding="utf-8")

        # Put a failing `mv` shim ahead of PATH to simulate an unwritable/read-only target
        fail_bin = self.root / "fail-mv-bin"
        fail_bin.mkdir()
        fail_mv = fail_bin / "mv"
        fail_mv.write_text(
            "#!/bin/sh\necho 'mv: read-only file system' >&2\nexit 1\n", encoding="utf-8"
        )
        fail_mv.chmod(fail_mv.stat().st_mode | stat.S_IXUSR)

        res = self.run_deploy(
            "-y",
            "up",
            env_extra={"PATH": f"{fail_bin}:{os.environ.get('PATH', '')}"},
        )
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("Failed to write SECRET_KEY", res.stderr)
        self.assertNotIn("Generated SECRET_KEY", res.stdout)
        self.assertEqual(self.read_docker_calls(), [])
        # Temporary .env.tmp.* files must be cleaned up on failure
        leftover_temps = list(self.deploy_dir.glob(".env.tmp.*"))
        self.assertEqual(leftover_temps, [])


if __name__ == "__main__":
    unittest.main()
