# The source of deploy/Deploy_Semantic_Model_Checklist.ipynb, in the "percent" format that scripts/build-deploy-notebook.mjs reads.
# Edit this file, then run: node scripts/build-deploy-notebook.mjs   (the notebook is generated: do not edit it by hand)
#   "# %% [markdown]"            a text cell; every line of it is a comment
#   "# %%"                       a code cell
#   '# %% tags=["parameters"]'   the code cell whose values Fabric lets a pipeline, a schedule or a job override
# A convention that test/deploy-notebook.test.js relies on: a code cell either only defines things (imports, constants, functions) or only does things.
# The tests import the cells that define; "Run all" runs the cells that do.

# %% [markdown]
# # Deploy the Semantic Model Checklist from a Fabric notebook
#
# This notebook deploys the **Semantic Model Checklist** from inside Fabric: a Fabric app built with the Rayfin CLI, and the Microsoft Foundry agents that
# review semantic models. It is the notebook form of the two commands in the repository's README. It runs the repository's own scripts and does not
# re-implement them:
#
# - step 1, `scripts/provision.mjs`: the Azure resource group with the Microsoft Foundry account, project and model deployment, the Microsoft Entra
#   service principal, and the Foundry Skills and agents;
# - step 2, `scripts/deploy-rayfin.mjs`: the Fabric workspace and app (`rayfin up`), the app's Microsoft sign-in registration and its secrets.
#
# Every step can be run again, so run the notebook again to update. The full guide is `docs/deploy-from-notebook.md` in the repository.
#
# **Deploy in 5 steps**
#
# 1. **Check what you need** (the list is below, and in the README). This notebook uses the Python runtime (not Spark) and needs no lakehouse.
# 2. **Get the project.** A public repository needs nothing: the notebook downloads it. For a private one, choose **Code, Download ZIP** on GitHub, open
#    **Resources** in this notebook (the left pane), choose **Built-in** and upload the zip there.
# 3. **Set the parameters** in the next cell: `subscription_id`, and for a private repository `source_zip = "builtin/<the name of the zip>"`. Leave
#    `mode = "check"` the first time.
# 4. **Select Run all.** The notebook installs the tools it needs in this session and asks you to sign in: it prints a code and an address; open the
#    address in a browser, enter the code and sign in. Read the result of the check. When it is clean, set `mode = "deploy"` and select **Run all** again.
#    A first deployment takes about 20 to 30 minutes; keep this tab open while it runs.
# 5. **Open the app** at the address that the last cell prints. A tenant administrator approves its sign-in once (the last cell says how).
#
# **The modes**
#
# | `mode` | What it does | Creates something |
# |---|---|---|
# | `check` | The prerequisite checks of both steps and a preview of the Azure part (`--what-if`). | no |
# | `deploy` | The checks, then step 1, then step 2. | yes |
# | `update-agents` | Only the Foundry Skills and agents (`scripts/deploy-agents.mjs`). It needs the state of a deployment made in this session. | yes |
# | `selftest` | Installs the tools, downloads the project and tests that everything starts, without a sign-in. It shows a report and ends the run with it when everything passes, or with an error when something does not. | no |
#
# **What you need**
#
# - A Fabric capacity to run this notebook, and outbound internet access from it to GitHub, nodejs.org, PyPI and Microsoft services (the guide lists the addresses).
# - For the account that signs in: Owner of the Azure subscription (or Contributor with User Access Administrator), permission to create Microsoft Entra
#   app registrations, and an active Fabric capacity on which it can create a workspace and a Rayfin app. Enough model quota in the region.
# - A tenant administrator, for two things only: the Fabric tenant setting **Users can use the Power BI Model Context Protocol server endpoint**, and the
#   one-time approval of the app's sign-in (the end of the run says how).
#
# **Security**
#
# - The notebook never prints a token or a secret. The deployment state, which holds the client secret of the Foundry service principal, stays in the
#   temporary folder of this session and is never printed.
# - The Azure CLI sign-in is kept in that folder too. Both disappear when the session ends.
# - A private repository needs either its zip (upload it to the Resources of this notebook and set `source_zip`: nothing else to create) or a GitHub token.
#   A token goes in an Azure Key Vault secret whose address you give in `github_token_secret`; it is read with `notebookutils` and sent to GitHub only.
#
# **Signing in without a device code (not tested)**
#
# Put the client id and the client secret of a service principal in two Azure Key Vault secrets, give their addresses in `sp_client_id_secret` and
# `sp_client_secret_secret`, and set `tenant_id`. The notebook then runs `az login --service-principal` and asks nobody. The service principal needs the
# same Azure and Entra rights as a person, and your Fabric tenant has to let service principals use the Fabric APIs.

# %% tags=["parameters"]
# Edit these values, then select Run all. Only mode, subscription_id and, for a private repository, source_zip need your attention at first.

# ---- What to do ---------------------------------------------------------------------------------------------------------------------------
mode = "check"                  # "check" (reads only), "deploy", "update-agents" or "selftest"
subscription_id = ""            # the Azure subscription that will hold the Foundry resources (needed by check and deploy)

# ---- Where the project comes from ---------------------------------------------------------------------------------------------------------
source_zip = ""                 # blank: download the project from GitHub (public). Private: the zip (Code, Download ZIP) uploaded to the Resources of this notebook, e.g. "builtin/semantic-model-checklist-rayfin-foundry-main.zip"
repo = "aantonellims/semantic-model-checklist-rayfin-foundry"   # the GitHub download: owner/name
ref = "main"                    # the GitHub download: a branch, a tag or a commit of the repository
github_token_secret = ""        # a private repository without a zip: the Azure Key Vault secret URL of a GitHub token that can read it

# ---- What is deployed, and where ----------------------------------------------------------------------------------------------------------
environment = "smchecklist"     # 3 to 20 lowercase letters or digits; every name the deployment creates starts from it
location = "swedencentral"      # Azure region of the Foundry resources
model = ""                      # blank: gpt-6.1-terra, which every validated journey ran on. Others (gpt-6.1-sol, gpt-5.4, or your own; gpt-6.2-sol does not run with the agents): docs/deployment.md, "Which model and which effort"
model_version = ""              # blank: the version of the models that document names; any other model needs its version (az cognitiveservices model list --location <region>)
reasoning_effort = ""           # blank: default, the model's own effort. Or low (a review about 40 % quicker and 20 % cheaper, and possibly more lenient on judgement checks: docs/deployment.md), none, minimal, medium, high or xhigh, written into all eight agents (the model must take it)
model_capacity = ""             # blank: 600 thousand tokens per minute for the model deployment, or what is free when that is less (300 at least); a number sets it exactly
fabric_capacity_name = ""       # blank: the only active Fabric capacity you can use (with several, the run stops and lists them); the demo models go on the capacity of the deployment
workspace_name = ""             # blank: the workspace "Semantic Model Checklist" (created when it does not exist, used as it is when it does); name another one for a second environment
model_writes = "disabled"       # "enabled" lets the Improve page apply approved changes to a model, after a backup
grant_admin_consent = False     # True approves the app's sign-in permissions for the whole tenant (needs an administrator)
build_demo_models = False       # True also builds the two demo semantic models after a deployment, when the repository has the demo-models script
demo_workspace_name = ""        # the workspace of the demo models; blank: the name that the demo-models script uses by default

# ---- Signing in ---------------------------------------------------------------------------------------------------------------------------
tenant_id = ""                  # blank: the tenant of the account that signs in
sp_client_id_secret = ""        # advanced: Key Vault secret URL holding a service principal's client id, to sign in without a device code
sp_client_secret_secret = ""    # advanced: Key Vault secret URL holding that service principal's client secret

# %%
# Helpers 1 of 3: settings, messages, and running commands with live output. This cell only defines things.
import hashlib
import json
import os
import platform
import queue
import re
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import zipfile
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlparse

WORK = Path(tempfile.gettempdir()) / "smc-deploy"   # everything this notebook keeps; it lasts as long as this session
TOOLS = WORK / "tools"
REPO_DIR = WORK / "repo"
MODES = ("check", "deploy", "update-agents", "selftest")
NODE_MAJORS = (20, 22, 24)      # the Node.js lines the project supports
NODE_INSTALL_MAJOR = 24         # the line that is downloaded when none of them is installed
MIN_AZ = (2, 50, 0)
MIN_AZD = (1, 37, 0)
GUID = re.compile(r"^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$")
STARTED = time.time()
RESULTS = []                    # what each step found; the self-test report is made from it
TIMINGS = {}                    # the seconds each step took


def say(text=""):
    print(text, flush=True)


def heading(title):
    say(f"\n==> {title}")


def banner(lines):
    width = max(len(line) for line in lines)
    say("\n" + "#" * (width + 4))
    for line in lines:
        say(f"# {line.ljust(width)} #")
    say("#" * (width + 4) + "\n")


def hide_secrets(text):
    """No tool may put a token in the notebook's output, so the shape of a token is hidden in every line that is shown."""
    text = re.sub(r"\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?", "[token hidden]", text)
    return re.sub(r"\bBearer\s+[\w.~+/=-]{16,}", "Bearer [token hidden]", text, flags=re.IGNORECASE)


@contextmanager
def timed(step):
    started = time.time()
    try:
        yield
    finally:
        TIMINGS[step] = round(time.time() - started, 1)


def record(step, ok, detail):
    RESULTS.append({"step": step, "ok": ok, "detail": detail, "seconds": TIMINGS.get(step)})
    seconds = f" ({TIMINGS[step]} s)" if step in TIMINGS else ""
    say(f"[{'ok' if ok else 'FAILED'}] {step}: {detail}{seconds}")


def attempt(p, step, work, *args):
    """Runs work(*args) as a named step and records its short result. In the self-test a failure is recorded and the run goes on, so that the report
    shows every problem at once. In every other mode a failure stops the notebook."""
    try:
        with timed(step):
            detail = work(*args)
    except Exception as error:
        if p["mode"] != "selftest":
            raise
        record(step, False, f"{error.__class__.__name__}: {str(error)[:400]}")
        return False
    record(step, True, detail)
    return True


class StepFailed(RuntimeError):
    """A command stopped with an error. The message ends with the last lines of its own output."""


def pump(stream, lines):
    """Reads a command's output on a thread, so that the notebook can keep showing signs of life. None marks the end of the output."""
    for line in stream:
        lines.put(line)
    lines.put(None)


def run(command, label, cwd=None, quiet=False, check=True, timeout=None, on_line=None, show=True):
    """Runs a command and shows its output line by line as it arrives. Returns an object with code, lines (the last 200) and stopped.
    quiet: show only a sign of life every 30 seconds, for long installs.  on_line: called with each line; when it returns True the command is stopped.
    check: raise StepFailed unless the command ends with exit code 0.  timeout: seconds after which the command is stopped.
    show=False keeps the command line out of the output (it holds a secret)."""
    if show:
        say("$ " + shlex.join(command))
    executable = shutil.which(command[0])
    if executable is None:
        raise StepFailed(f"{label}: {command[0]} was not found on the PATH.")
    process = subprocess.Popen([executable, *command[1:]], cwd=cwd, env=dict(os.environ, PYTHONUNBUFFERED="1"), stdin=subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace", bufsize=1)
    lines = queue.Queue()
    threading.Thread(target=pump, args=(process.stdout, lines), daemon=True).start()
    tail = []
    started = last_sign = time.time()
    gone_since = None
    stopped = timed_out = False
    try:
        while True:
            try:
                line = lines.get(timeout=1)
            except queue.Empty:
                now = time.time()
                if process.poll() is not None:
                    gone_since = gone_since or now
                    if now - gone_since >= 3:
                        break       # the command has ended, but a process that it started still holds its output open
                if timeout and now - started > timeout and not timed_out:
                    timed_out = True
                    process.kill()
                elif quiet and now - last_sign >= 30:
                    say(f"  ... {label} is still running ({int(now - started)} s)")
                    last_sign = now
                continue
            gone_since = None
            if line is None:
                break
            line = hide_secrets(line.rstrip("\r\n"))
            tail = (tail + [line])[-200:]
            if not quiet:
                say(line)
            if on_line and not stopped and on_line(line):
                stopped = True
                process.terminate()
    except BaseException:
        process.kill()
        raise
    code = process.wait()
    if check and not stopped and (code != 0 or timed_out):
        reason = f"did not finish within {timeout} seconds" if timed_out else f"stopped with exit code {code}"
        raise StepFailed(f"{label} {reason}. The end of its output:\n" + "\n".join(tail[-15:]))
    return SimpleNamespace(code=code, lines=tail, stopped=stopped)


def add_to_path(folder):
    folder = str(folder)
    if folder not in os.environ["PATH"].split(os.pathsep):
        os.environ["PATH"] = folder + os.pathsep + os.environ["PATH"]


def probe(name, args, timeout=120):
    """The output of a quick command, or "" when the tool is missing or fails. It is how the notebook finds out what is already installed."""
    executable = shutil.which(name)
    if executable is None:
        return ""
    try:
        done = subprocess.run([executable, *args], capture_output=True, text=True, timeout=timeout, stdin=subprocess.DEVNULL,
                              env=dict(os.environ, PYTHONUNBUFFERED="1"))
    except (OSError, subprocess.TimeoutExpired):
        return ""
    return done.stdout if done.returncode == 0 else ""


def parse_version(text):
    match = re.search(r"(\d+)\.(\d+)\.(\d+)", text or "")
    return tuple(int(part) for part in match.groups()) if match else None


def at_least(version, minimum):
    return version is not None and version >= minimum


# %%
# Helpers 2 of 3: the tools the project's scripts need (Node.js, the Azure CLI, azd). They are installed without administrator rights, in TOOLS. This cell only defines things.
class DownloadRefused(RuntimeError):
    def __init__(self, url, status):
        parsed = urlparse(url)
        super().__init__(f"{parsed.netloc} answered HTTP {status} for {parsed.path}")
        self.status = status


def platform_tags():
    """The names that nodejs.org and the azd releases use for this machine: ("linux", "x64" or "arm64")."""
    system = platform.system().lower()
    arch = {"x86_64": "x64", "amd64": "x64", "aarch64": "arm64", "arm64": "arm64"}.get(platform.machine().lower())
    if system != "linux" or arch is None:
        raise RuntimeError(f"This notebook installs tools only on Linux (x86-64 or arm64), the system of Fabric notebooks; this is {platform.system()} "
                           f"{platform.machine()}. Install Node.js 20, 22 or 24, the Azure CLI 2.50+ and azd 1.37+ yourself.")
    return system, arch


def get_text(url):
    import requests    # part of the Fabric runtime
    try:
        response = requests.get(url, timeout=(15, 60))
    except requests.RequestException as error:
        raise RuntimeError(f"Could not reach {urlparse(url).netloc} ({error.__class__.__name__}). Check that this workspace can open outbound "
                           "connections to it (docs/deploy-from-notebook.md, Troubleshooting).") from None
    if response.status_code != 200:
        raise DownloadRefused(url, response.status_code)
    return response.text


def download(url, destination, headers=None, sha256=None):
    """Downloads a file to disk in pieces and returns its size in bytes. The query part of the address (it can hold a token) is never shown."""
    import requests    # part of the Fabric runtime
    parsed = urlparse(url)
    say(f"  downloading from {parsed.netloc}{parsed.path}")
    destination.parent.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256()
    size = 0
    try:
        with requests.get(url, headers=headers, stream=True, timeout=(15, 120)) as response:
            if response.status_code != 200:
                raise DownloadRefused(url, response.status_code)
            with open(destination, "wb") as file:
                for piece in response.iter_content(1 << 20):
                    file.write(piece)
                    digest.update(piece)
                    size += len(piece)
    except requests.RequestException as error:
        raise RuntimeError(f"Could not reach {parsed.netloc} ({error.__class__.__name__}). Check that this workspace can open outbound "
                           "connections to it (docs/deploy-from-notebook.md, Troubleshooting).") from None
    if sha256 and digest.hexdigest() != sha256:
        destination.unlink()
        raise RuntimeError(f"{destination.name} does not match its published checksum, so it was removed. Run again.")
    return size


def unpack_tar(archive, destination):
    with tarfile.open(archive) as bundle:
        try:
            bundle.extractall(destination, filter="data")
        except TypeError:       # a Python without extraction filters
            bundle.extractall(destination)


def supported_node(text):
    version = parse_version(text)
    return version is not None and version[0] in NODE_MAJORS


def pick_node_archive(shasums, arch):
    """From the SHASUMS256.txt of nodejs.org: the file name and the checksum of the Linux archive of this architecture."""
    match = re.search(rf"^([0-9a-f]{{64}})\s+(node-v\d+\.\d+\.\d+-linux-{arch}\.tar\.gz)\s*$", shasums, re.MULTILINE)
    if match is None:
        raise RuntimeError(f"nodejs.org lists no Linux {arch} archive for Node.js {NODE_INSTALL_MAJOR}.")
    return match.group(2), match.group(1)


def install_node():
    """Downloads the latest Node.js of NODE_INSTALL_MAJOR (the portable archive, checked against nodejs.org's checksum) and returns its bin folder."""
    _, arch = platform_tags()
    base = f"https://nodejs.org/dist/latest-v{NODE_INSTALL_MAJOR}.x"
    name, checksum = pick_node_archive(get_text(f"{base}/SHASUMS256.txt"), arch)
    folder = TOOLS / name[: -len(".tar.gz")]
    if not (folder / "bin" / "node").exists():
        archive = TOOLS / name
        download(f"{base}/{name}", archive, sha256=checksum)
        unpack_tar(archive, TOOLS)
        archive.unlink()
    return folder / "bin"


def ensure_node():
    """Uses a Node.js of a supported line when there is one, else the one of an earlier run, else downloads one. Returns a short text for the report."""
    source = "found on the PATH"
    if not supported_node(probe("node", ["--version"])):
        cached = sorted(TOOLS.glob(f"node-v{NODE_INSTALL_MAJOR}.*/bin/node"))
        if cached:
            add_to_path(cached[-1].parent)
            source = "kept from an earlier run"
        else:
            add_to_path(install_node())
            source = "downloaded"
    version = probe("node", ["--version"]).strip()
    if not supported_node(version):
        raise RuntimeError(f"Node.js {version or 'is not working'}; the project needs Node.js 20, 22 or 24.")
    return f"Node.js {version} ({source})"


def az_version():
    match = re.search(r'"azure-cli":\s*"(\d+\.\d+\.\d+)"', probe("az", ["version", "--output", "json"]))
    return parse_version(match.group(1)) if match else None


def install_azure_cli():
    """Installs the Azure CLI with pip into an environment of its own (so that it cannot disturb the packages of this notebook) and links it as TOOLS/bin/az."""
    venv = TOOLS / "azure-cli-venv"
    run([sys.executable, "-m", "venv", str(venv)], "create a Python environment for the Azure CLI", quiet=True)
    run([str(venv / "bin" / "python"), "-m", "pip", "install", "--disable-pip-version-check", "--progress-bar", "off", "azure-cli"],
        "pip install azure-cli (a few minutes)", quiet=True)
    (TOOLS / "bin").mkdir(parents=True, exist_ok=True)
    link = TOOLS / "bin" / "az"
    if link.is_symlink() or link.exists():
        link.unlink()
    link.symlink_to(venv / "bin" / "az")


def ensure_azure_cli():
    source = "found on the PATH"
    if not at_least(az_version(), MIN_AZ):
        if (TOOLS / "bin" / "az").exists():
            source = "kept from an earlier run"
        else:
            install_azure_cli()
            source = "installed with pip"
        add_to_path(TOOLS / "bin")
    version = az_version()
    if not at_least(version, MIN_AZ):
        raise RuntimeError(f"The Azure CLI is {'.'.join(map(str, version)) if version else 'not working'}; 2.50 or newer is needed. "
                           f"Remove {WORK} (or restart the session) and run again.")
    return f"Azure CLI {'.'.join(map(str, version))} ({source})"


def install_azd(folder):
    """Downloads the stable azd (the same archive that https://aka.ms/install-azd.sh installs, but into a folder of this session) as folder/azd."""
    _, arch = platform_tags()
    name = f"azd-linux-{'amd64' if arch == 'x64' else 'arm64'}"
    archive = TOOLS / f"{name}.tar.gz"
    download(f"https://azuresdkartifacts.z5.web.core.windows.net/azd/standalone/release/stable/{name}.tar.gz", archive)
    folder.mkdir(parents=True, exist_ok=True)
    unpack_tar(archive, folder)
    archive.unlink()
    binary = next(folder.glob("azd-linux-*"))
    binary.replace(folder / "azd")
    (folder / "azd").chmod(0o755)


def ensure_azd():
    source = "found on the PATH"
    if not at_least(parse_version(probe("azd", ["version"])), MIN_AZD):
        folder = TOOLS / "azd"
        if (folder / "azd").exists():
            source = "kept from an earlier run"
        else:
            install_azd(folder)
            source = "downloaded"
        add_to_path(folder)
    version = parse_version(probe("azd", ["version"]))
    if not at_least(version, MIN_AZD):
        raise RuntimeError(f"azd is {'.'.join(map(str, version)) if version else 'not working'}; 1.37 or newer is needed.")
    return f"azd {'.'.join(map(str, version))} ({source})"


# %%
# Helpers 3 of 3: the parameters, the project, the sign-in, the scripts and the report. This cell only defines things.
REACHABILITY = [
    ("GitHub API", "https://api.github.com/"),
    ("GitHub downloads", "https://codeload.github.com/"),
    ("Node.js downloads", "https://nodejs.org/dist/"),
    ("PyPI", "https://pypi.org/simple/pip/"),
    ("PyPI files", "https://files.pythonhosted.org/"),
    ("azd downloads", "https://azuresdkartifacts.z5.web.core.windows.net/"),
    ("npm packages of the app", "https://ms-feed-25.pkgs.visualstudio.com/"),
    ("Microsoft sign-in", "https://login.microsoftonline.com/"),
    ("Azure Resource Manager", "https://management.azure.com/"),
    ("Microsoft Graph", "https://graph.microsoft.com/"),
    ("Fabric API", "https://api.fabric.microsoft.com/"),
]
PARAMETER_NAMES = ("mode", "environment", "repo", "ref", "github_token_secret", "subscription_id", "tenant_id", "location", "model", "model_version", "reasoning_effort", "model_capacity",
                   "fabric_capacity_name", "workspace_name", "model_writes", "grant_admin_consent", "build_demo_models", "demo_workspace_name", "source_zip",
                   "sp_client_id_secret", "sp_client_secret_secret")
REASONING_EFFORTS = ("default", "none", "minimal", "low", "medium", "high", "xhigh")
# The options of the project's scripts that a parameter sets: (parameter, option, the scripts that take it). An empty parameter leaves the option out.
VALUE_OPTIONS = [
    ("subscription_id", "--subscription", ("preflight", "provision", "deploy-rayfin")),
    ("environment", "--environment", ("preflight", "provision", "deploy-rayfin", "deploy-agents")),
    ("location", "--location", ("preflight", "provision")),
    ("model", "--model", ("preflight", "provision")),
    ("model_version", "--model-version", ("preflight", "provision")),
    ("reasoning_effort", "--reasoning-effort", ("provision", "deploy-agents")),
    ("model_capacity", "--model-capacity", ("preflight", "provision")),
    ("fabric_capacity_name", "--capacity-name", ("preflight", "deploy-rayfin")),
    ("workspace_name", "--workspace-name", ("deploy-rayfin",)),
    ("model_writes", "--model-writes", ("deploy-rayfin",)),
]


def parse_secret_url(url):
    """https://<vault>.vault.azure.net/secrets/<name>[/<version>] gives ("https://<vault>.vault.azure.net/", "<name>")."""
    parsed = urlparse(url)
    parts = [part for part in parsed.path.split("/") if part]
    if parsed.scheme != "https" or not parsed.netloc or len(parts) < 2 or parts[0] != "secrets":
        raise ValueError(f"{url!r} is not an Azure Key Vault secret URL such as https://<vault>.vault.azure.net/secrets/<name>")
    return f"https://{parsed.netloc}/", parts[1]


def notebook_utils():
    """notebookutils exists only inside Fabric. It is looked up here so that the same code also runs on a laptop; None when it is not there."""
    try:
        import notebookutils
        return notebookutils
    except ImportError:
        return globals().get("notebookutils")


def read_secret(url):
    """The value of an Azure Key Vault secret. It is returned to the caller and never printed."""
    vault, name = parse_secret_url(url)
    utils = notebook_utils()
    if utils is None:
        raise RuntimeError("Key Vault secrets can be read only inside a Fabric notebook (notebookutils is not available here).")
    return utils.credentials.getSecret(vault, name)


def local_zip(path_text):
    """The zip file that `path_text` names in this session, or None. A path is taken as it is (for example /lakehouse/default/Files/x.zip); a relative path such
    as builtin/x.zip, which is how a file uploaded to the Resources of the notebook is named, is also looked for in the Resources folder of the notebook."""
    path = Path(path_text).expanduser()
    if path.is_file():
        return path
    resources = getattr(notebook_utils(), "nbResPath", None)
    if resources and not path.anchor:
        inside = Path(resources) / path
        if inside.is_file():
            return inside
    return None


def read_parameters(values):
    """Takes the variables of the parameters cell (a dict such as globals()), checks them and returns them as one clean dict. A wrong value stops the
    notebook before anything is done."""
    p = {name: str(values.get(name, "") if values.get(name) is not None else "").strip() for name in PARAMETER_NAMES}
    for name in ("grant_admin_consent", "build_demo_models"):
        p[name] = str(values.get(name, False)).strip().lower() in ("true", "1", "yes")
    problems = []
    if p["mode"] not in MODES:
        problems.append(f'mode must be one of {", ".join(MODES)} (it is "{p["mode"]}")')
    if not re.fullmatch(r"[a-z0-9]{3,20}", p["environment"]):
        problems.append("environment must be 3 to 20 lowercase letters or digits")
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", p["repo"]):
        problems.append("repo must look like owner/name")
    if not re.fullmatch(r"[A-Za-z0-9_./-]+", p["ref"]):
        problems.append("ref must be a branch, a tag or a commit")
    if p["subscription_id"] and not GUID.match(p["subscription_id"]):
        problems.append("subscription_id must be the GUID of the subscription")
    if p["mode"] == "deploy" and not p["subscription_id"]:
        problems.append("mode deploy needs subscription_id")
    if p["tenant_id"] and not re.fullmatch(r"[A-Za-z0-9.-]+", p["tenant_id"]):
        problems.append("tenant_id must be a tenant GUID or a domain name")
    if not re.fullmatch(r"[a-z0-9]+", p["location"]):
        problems.append("location must be an Azure region name such as swedencentral")
    if p["model"] and not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", p["model"]):
        problems.append("model must be blank or the name of a model, such as gpt-6.1-terra")
    if p["model_version"] and not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,31}", p["model_version"]):
        problems.append("model_version must be blank or the version of the model, such as 2026-10-26")
    if p["reasoning_effort"] and p["reasoning_effort"] not in REASONING_EFFORTS:
        problems.append(f'reasoning_effort must be blank or one of {", ".join(REASONING_EFFORTS)} (it is "{p["reasoning_effort"][:40]}")')
    if p["model_capacity"] and not re.fullmatch(r"[1-9][0-9]*", p["model_capacity"]):
        problems.append("model_capacity must be blank or a whole number greater than 0")
    if p["model_writes"] not in ("enabled", "disabled"):
        problems.append('model_writes must be "enabled" or "disabled"')
    if len(p["demo_workspace_name"]) > 256 or not p["demo_workspace_name"].isprintable():
        problems.append("demo_workspace_name must be a workspace name of at most 256 characters")
    if len(p["workspace_name"]) > 256 or not p["workspace_name"].isprintable():
        problems.append("workspace_name must be a workspace name of at most 256 characters")
    if p["source_zip"] and not (p["source_zip"].lower().startswith("https://") or local_zip(p["source_zip"])):
        problems.append("source_zip is not a zip that this session can see: upload the zip to the Resources of this notebook (the left pane, Built-in, Upload) and give its path "
                        "as builtin/<name>.zip; a zip in the default lakehouse of this notebook is /lakehouse/default/Files/<name>.zip; or give an https address")
    for name in ("github_token_secret", "sp_client_id_secret", "sp_client_secret_secret"):
        if p[name]:
            try:
                parse_secret_url(p[name])
            except ValueError as error:
                problems.append(f"{name}: {error}")
    if bool(p["sp_client_id_secret"]) != bool(p["sp_client_secret_secret"]):
        problems.append("sp_client_id_secret and sp_client_secret_secret go together")
    if p["sp_client_id_secret"] and not p["tenant_id"]:
        problems.append("signing in with a service principal needs tenant_id")
    if problems:
        raise ValueError("Fix the parameters cell:\n- " + "\n- ".join(problems))
    return p


def show_parameters(p):
    """Shows the parameters. A Key Vault address is shown as the name of its secret and a download address without its query part (it can hold a token):
    the notebook never has to print a value that is a secret."""
    for name in PARAMETER_NAMES:
        value = p[name]
        if name.endswith("_secret") and value:
            value = f"the Key Vault secret {parse_secret_url(value)[1]}"
        elif name == "source_zip" and value.lower().startswith("https://"):
            parsed = urlparse(value)
            value = f"https://{parsed.netloc}{parsed.path} (the rest of the address is not shown)"
        say(f"  {name:<26} {value if value != '' else '(blank)'}")


def prepare_session():
    """Creates the folders of this session and keeps the Azure CLI's sign-in in them (unless AZURE_CONFIG_DIR is already set)."""
    TOOLS.mkdir(parents=True, exist_ok=True)
    os.environ.setdefault("AZURE_CONFIG_DIR", str(WORK / "azure-config"))
    os.environ["AZURE_CORE_LOGIN_EXPERIENCE_V2"] = "off"    # no interactive subscription picker: nobody is at a terminal


def filesystem_of(folder):
    """The type of the file system that holds a folder ("tmpfs" lives in memory; "noexec" means programs cannot run from it), from /proc/mounts."""
    mounts = Path("/proc/mounts")
    if not mounts.exists():
        return ""
    best = ("", "", "")
    for line in mounts.read_text().splitlines():
        fields = line.split()
        if len(fields) >= 4 and str(folder).startswith(fields[1]) and len(fields[1]) >= len(best[0]):
            best = (fields[1], fields[2], fields[3])
    return best[1] + (" noexec" if "noexec" in best[2].split(",") else "")


def runtime_facts():
    """One line about the machine this session runs on."""
    cpus = f"{os.cpu_count()} vCPU visible"
    quota = Path("/sys/fs/cgroup/cpu.max")
    if quota.exists():
        fields = quota.read_text().split()
        if len(fields) == 2 and fields[0] != "max":
            cpus = f"{int(fields[0]) / int(fields[1]):g} vCPU by quota ({os.cpu_count()} visible)"
    parts = [f"Python {platform.python_version()}", f"{platform.system()} {platform.machine()}", cpus]
    meminfo = Path("/proc/meminfo")
    if meminfo.exists():
        match = re.search(r"MemTotal:\s+(\d+) kB", meminfo.read_text())
        if match:
            parts.append(f"{int(match.group(1)) / 1048576:.1f} GB RAM")
    temp = tempfile.gettempdir()
    parts.append(f"{shutil.disk_usage(temp).free / 1e9:.0f} GB free in {temp} ({filesystem_of(temp) or 'file system unknown'})")
    return ", ".join(parts)


def check_outbound():
    """Asks each address the notebook needs for any answer. A blocked address is named here, so that a locked-down workspace is recognised at once."""
    import requests    # part of the Fabric runtime
    blocked = []
    for name, url in REACHABILITY:
        try:
            requests.head(url, timeout=8, allow_redirects=False)
            status = "reachable"
        except requests.RequestException as error:
            status = f"NOT reachable ({error.__class__.__name__})"
            blocked.append(name)
        say(f"  {name:<26} {url:<52} {status}")
    if blocked:
        return f"{len(REACHABILITY) - len(blocked)} of {len(REACHABILITY)} addresses reachable; blocked: {', '.join(blocked)}"
    return f"all {len(REACHABILITY)} addresses reachable"


def folder_stats(folder):
    """(number of files, bytes) of a folder, leaving node_modules out."""
    count = size = 0
    for current, directories, files in os.walk(folder):
        directories[:] = [name for name in directories if name != "node_modules"]
        for name in files:
            count += 1
            size += os.lstat(os.path.join(current, name)).st_size
    return count, size


def github_refusal(status, p):
    where = f"{p['repo']} at {p['ref']}"
    if status == 404:
        return (f"GitHub does not have {where}, or the repository is private and the token is missing or cannot read it. Check repo and ref. For a "
                "private repository, either upload its zip to the Resources of this notebook (Code, Download ZIP on GitHub) and set source_zip to builtin/<name>.zip, "
                "or set github_token_secret.")
    if status == 401:
        return "GitHub refused the token of github_token_secret: it is wrong, expired or revoked."
    if status in (403, 429):
        return ("GitHub refused the download. The usual reason is the limit on anonymous downloads from this network; set github_token_secret, "
                "which raises the limit, or upload the zip of the project to the Resources of this notebook and set source_zip to builtin/<name>.zip.")
    return f"GitHub answered HTTP {status} for {where}."


def fetch_repo_zip(p, archive):
    """Puts a zip of the repository at `archive` and says where it came from. The GitHub token, when there is one, goes to api.github.com only."""
    source = p["source_zip"]
    if source and not source.lower().startswith("https://"):
        found = local_zip(source)
        if found is None:
            raise FileNotFoundError(f"source_zip {source!r} is not a file of this session: upload the zip to the Resources of this notebook and give builtin/<name>.zip.")
        shutil.copyfile(found, archive)
        return f"the zip {found.name} of this session"
    if source:
        url, headers, origin = source, {}, f"{urlparse(source).netloc}"
    else:
        url = f"https://api.github.com/repos/{p['repo']}/zipball/{p['ref']}"
        headers = {"Accept": "application/vnd.github+json"}
        if p["github_token_secret"]:
            headers["Authorization"] = "Bearer " + read_secret(p["github_token_secret"])
        origin = f"GitHub {p['repo']}@{p['ref']}" + (" with a token" if p["github_token_secret"] else " without a token")
    try:
        download(url, archive, headers=headers)
    except DownloadRefused as refused:
        raise RuntimeError(github_refusal(refused.status, p) if not source else str(refused)) from None
    return origin


def replace_folder(source, target):
    """Puts the folder source where target is, removing what is there. On Windows an antivirus scan or the search indexer can hold a folder that was just written, and
    the removal or the rename is then refused for a moment, so it is tried again a few times. Fabric notebooks run on Linux, where the first try works."""
    for attempt in range(8):
        shutil.rmtree(target, ignore_errors=True)
        try:
            source.replace(target)
            return
        except OSError:
            if attempt == 7:
                raise
            time.sleep(0.5 * (attempt + 1))


def unpack_repo(archive):
    """Unpacks the zip into REPO_DIR and returns (version, reused). The zip of a GitHub archive holds one folder named owner-repo-<commit>, which is the version. The zip
    that "Download ZIP" makes names its folder after the branch, so its own content (a hash of the file) stands for the version. When REPO_DIR already holds that version
    nothing is replaced, so the deployment state and the installed dependencies stay. A new version replaces the folder and keeps the deployment state."""
    staging = WORK / "repo-new"
    shutil.rmtree(staging, ignore_errors=True)
    with zipfile.ZipFile(archive) as bundle:
        bundle.extractall(staging)
    entries = list(staging.iterdir())
    top = entries[0] if len(entries) == 1 and entries[0].is_dir() else staging
    match = re.search(r"-([0-9a-f]{7,40})$", top.name)
    commit = match.group(1) if match else "zip-" + hashlib.sha256(Path(archive).read_bytes()).hexdigest()[:10]
    marker = REPO_DIR / ".smc-commit"
    if marker.is_file() and marker.read_text().strip() == commit:
        shutil.rmtree(staging, ignore_errors=True)
        return commit, True
    state = REPO_DIR / "infra" / ".deployment"
    if state.is_dir():
        shutil.copytree(state, top / "infra" / ".deployment", dirs_exist_ok=True)
    replace_folder(top, REPO_DIR)
    shutil.rmtree(staging, ignore_errors=True)
    marker.write_text(commit + "\n")
    return commit, False


def download_repo(p):
    """Downloads and unpacks the project. Returns a short text for the report."""
    WORK.mkdir(parents=True, exist_ok=True)
    archive = WORK / "repo.zip"
    origin = fetch_repo_zip(p, archive)
    zip_size = archive.stat().st_size
    commit, reused = unpack_repo(archive)
    archive.unlink()
    if not (REPO_DIR / "scripts" / "deploy.mjs").is_file():
        raise RuntimeError("This zip does not look like the project: scripts/deploy.mjs is not in it.")
    files, size = folder_stats(REPO_DIR)
    kept = "; the folder of this version was kept as it was" if reused else ""
    what = "version" if commit.startswith("zip-") else "commit"
    return f"{origin}, {what} {commit}, zip {zip_size / 1e6:.1f} MB, {files} files, {size / 1e6:.1f} MB unpacked{kept}"


def account_json():
    """The account the Azure CLI is signed in with, or None."""
    text = probe("az", ["account", "show", "--output", "json"])
    return json.loads(text) if text.strip() else None


def signed_in_for(p):
    """True when the Azure CLI already holds a working sign-in for the tenant asked for (a rerun in the same session needs no new code)."""
    account = account_json()
    if account is None:
        return False
    wanted = p["tenant_id"].lower()
    if wanted and wanted not in (account.get("tenantId", "").lower(), account.get("tenantDefaultDomain", "").lower()):
        return False
    return bool(probe("az", ["account", "get-access-token", "--query", "expiresOn", "--output", "tsv"]).strip())


def show_device_code(line):
    """Makes the code impossible to miss. Returns False: it never stops the sign-in."""
    match = re.search(r"open the page (https?://\S+) and enter the code (\S+)", line)
    if match:
        banner(["SIGN IN NOW", f"1. Open {match.group(1)} in a browser.", f"2. Enter the code {match.group(2)}.",
                "3. Sign in with the account that has the rights listed at the top of this notebook.",
                "This cell waits for you; the code is valid for about 15 minutes."])
    return False


def sign_in_service_principal(p):
    """Signs in with a service principal whose client id and secret are Key Vault secrets. The command line is not shown: it holds the secret."""
    client_id = read_secret(p["sp_client_id_secret"])
    client_secret = read_secret(p["sp_client_secret_secret"])
    say("Signing in with the service principal of the two Key Vault secrets.")
    run(["az", "login", "--service-principal", "--username", client_id, "--password", client_secret, "--tenant", p["tenant_id"], "--output", "none"],
        "az login (service principal)", show=False)


def expired_code_message(text):
    """What to tell a person whose device code ran out before the sign-in was finished, or None for any other failure. When nobody finishes it, the Azure CLI
    ends its wait with Microsoft Entra's last answer, AADSTS70016 ("Authorization is pending"), which does not say that the code has expired."""
    if re.search(r"AADSTS70016|AADSTS70019|code (has )?expired", text, re.IGNORECASE):
        return ("The device code was not used to finish the sign-in within 15 minutes, so it has expired. Run this cell again to get a new code, open the address, "
                "enter the code at once and complete every prompt that follows, such as a multi-factor, passkey or Windows Hello prompt on the computer where you opened the page.")
    return None


def sign_in(p):
    """Signs in to Azure and selects the subscription. azd needs nothing more: the project's scripts configure azd (in its own profile) to use this account."""
    if p["sp_client_id_secret"]:
        sign_in_service_principal(p)
    elif signed_in_for(p):
        say("The Azure CLI of this session is already signed in; that sign-in is used. (az logout, in a cell, signs it out.)")
    else:
        command = ["az", "login", "--use-device-code", "--output", "none"]
        if p["tenant_id"]:
            command += ["--tenant", p["tenant_id"]]
        try:
            run(command, "az login", on_line=show_device_code, timeout=20 * 60)
        except StepFailed as error:
            advice = expired_code_message(str(error))
            if advice is None:
                raise
            raise StepFailed(advice) from None
    if p["subscription_id"]:
        run(["az", "account", "set", "--subscription", p["subscription_id"]], "az account set")
    account = account_json()
    if account is None:
        raise RuntimeError("The sign-in did not leave an account in the Azure CLI.")
    return f"signed in as {account['user']['name']}, subscription {account['name']} ({account['id']}), tenant {account['tenantId']}"


def probe_device_code():
    """Starts a device-code sign-in only to see that Microsoft Entra issues a code, then stops it. Nobody has to answer. Used by the self-test."""
    seen = []

    def watch(line):
        if "enter the code" in line:
            seen.append(line)
            return True
        return False

    result = run(["az", "login", "--use-device-code", "--output", "none"], "az login (probe)", quiet=True, check=False, timeout=60, on_line=watch)
    if not seen:
        raise RuntimeError("no device code was issued: " + " | ".join(result.lines[-3:]))
    return "Microsoft Entra issued a device code; the probe stopped the sign-in"


def script_command(script, p, extra=()):
    """The command line of one of the project's scripts for these parameters, such as node scripts/provision.mjs --subscription ..."""
    command = ["node", f"scripts/{script}.mjs"]
    for parameter, option, scripts in VALUE_OPTIONS:
        if script in scripts and p.get(parameter) not in ("", None):
            command += [option, str(p[parameter])]
    if script == "deploy-rayfin" and p["grant_admin_consent"]:
        command.append("--grant-admin-consent")
    return command + list(extra)


def run_script(script, p, label, extra=(), check=True):
    """Runs one of the project's scripts in the project folder. When it fails, the notebook stops with the end of the script's own output."""
    return run(script_command(script, p, extra), label, cwd=REPO_DIR, check=check)


def check_scripts_load():
    """Starts each script the notebook uses with --help, which prints its usage and stops: they all load on this Node.js, and no sign-in is involved."""
    names = ("preflight", "provision", "deploy-rayfin", "deploy-agents", "deploy")
    for name in names:
        run(["node", f"scripts/{name}.mjs", "--help"], f"node scripts/{name}.mjs --help", cwd=REPO_DIR, quiet=True)
    return f"node scripts/<name>.mjs --help ended with exit code 0 for all of {', '.join(names)}"


def do_check(p):
    """Mode check: reads only. Returns the list of what found problems."""
    heading("Check: the prerequisites of both steps (reads only)")
    problems = []
    if run_script("preflight", p, "preflight", check=False).code != 0:
        problems.append("the prerequisite checks")
    if p["subscription_id"]:
        heading("Check: a preview of the Azure part (what-if: nothing is created)")
        if run_script("provision", p, "azure what-if", extra=["--what-if"], check=False).code != 0:
            problems.append("the preview of the Azure part")
    else:
        say("\nsubscription_id is blank, so the preview of the Azure part (what-if) was skipped.")
    return problems


def do_deploy(p):
    """Mode deploy: the checks of both steps, then step 1, then step 2. Returns the output lines of step 2."""
    heading("Deploy: the prerequisite checks of both steps, before anything is created")
    run_script("preflight", p, "preflight")
    heading("Deploy, step 1 of 2: Azure, Microsoft Entra and Microsoft Foundry (about 12 to 20 minutes)")
    run_script("provision", p, "step 1 (scripts/provision.mjs)")
    heading("Deploy, step 2 of 2: the Fabric app, created and deployed with the Rayfin CLI (about 7 to 8 minutes)")
    return run_script("deploy-rayfin", p, "step 2 (scripts/deploy-rayfin.mjs)").lines


def state_file(environment):
    return REPO_DIR / "infra" / ".deployment" / environment / "state.json"


def do_update_agents(p):
    """Mode update-agents: only the Foundry Skills and agents. The script reads what step 1 recorded, which only exists in the session that ran it."""
    if not state_file(p["environment"]).is_file():
        raise RuntimeError(f'update-agents needs the state that step 1 recorded for "{p["environment"]}", and this session has none: a new session starts '
                           'empty. Use mode = "deploy" instead; it is safe to run again and brings the agents, the Skills and the app up to date.')
    run_script("deploy-agents", p, "agents (scripts/deploy-agents.mjs)")


def option_in_help(help_text, option):
    """True when a usage text names the option itself: --capacity is not found inside --capacity-id."""
    return re.search(rf"(?<![\w-]){re.escape(option)}(?![\w-])", help_text) is not None


def json_from(command, args):
    """What a quick command printed, as JSON, or None when it failed or did not print JSON."""
    try:
        return json.loads(probe(command, args))
    except ValueError:
        return None


def deployment_capacity(p):
    """The Fabric capacity that the workspace of the deployment is on, as (id, display name), or None when it cannot be read: a capacity that the script
    chooses for itself can be another one, because it also counts a Premium Per User capacity, which every PPU user can see. Only reads."""
    workspace_id = state_facts(p["environment"]).get("workspace_id")
    if not workspace_id:
        return None
    fabric = ["rest", "--method", "get", "--resource", "https://api.fabric.microsoft.com", "--only-show-errors", "--output", "json", "--url"]
    workspace = json_from("az", fabric + [f"https://api.fabric.microsoft.com/v1/workspaces/{workspace_id}"])
    capacity_id = workspace.get("capacityId") if isinstance(workspace, dict) else None
    if not capacity_id:
        return None
    listed = json_from("az", fabric + ["https://api.fabric.microsoft.com/v1/capacities"])
    named = [item.get("displayName", "") for item in (listed or {}).get("value", []) if str(item.get("id", "")).lower() == capacity_id.lower()] if isinstance(listed, dict) else []
    return capacity_id, (named[0] if named else "")


def demo_command(p, help_text, capacity=None):
    """The command line of the demo-models script for these parameters, and the sentences that say what was passed to it or left out. An option is passed only
    when the usage text of the script (help_text) names it, so that an older version of the script, which lacks the option, still runs. capacity is the
    (id, name) of the capacity of the deployment, which is used when fabric_capacity_name is blank."""
    command, notes = ["node", "scripts/demo-models.mjs"], []
    if p["fabric_capacity_name"]:
        if option_in_help(help_text, "--capacity"):
            command += ["--capacity", p["fabric_capacity_name"]]
            notes.append(f'Capacity: "{p["fabric_capacity_name"]}" (fabric_capacity_name, the capacity of the deployment) is given with --capacity. It is used only when '
                         "the workspace has to be created, and it must be Active.")
        else:
            notes.append("The usage text of the demo-models script does not mention --capacity (an older version, or it could not be read), so fabric_capacity_name was "
                         "not passed to it: the script chooses the capacity itself.")
    elif capacity and option_in_help(help_text, "--capacity-id"):
        command += ["--capacity-id", capacity[0]]
        label = f'"{capacity[1]}" ({capacity[0]})' if capacity[1] else capacity[0]
        notes.append(f"Capacity: the workspace of the deployment is on {label}, so the demo workspace is created there (--capacity-id). It is used only when the "
                     "workspace has to be created, and it must be Active.")
    elif option_in_help(help_text, "--capacity"):
        notes.append("Capacity: fabric_capacity_name is blank and the capacity of the deployment could not be read, so none is named. The script uses the only Active "
                     "capacity that the account can see (a Premium Per User capacity counts), and stops and lists them when there are several (set fabric_capacity_name "
                     "to choose).")
    if p["demo_workspace_name"]:
        if option_in_help(help_text, "--workspace-name"):
            command += ["--workspace-name", p["demo_workspace_name"]]
        else:
            notes.append("The usage text of the demo-models script does not mention --workspace-name (an older version, or it could not be read), so demo_workspace_name "
                         "was not passed to it: the script uses its own workspace name.")
    return command, notes


def demo_plan_lines(p, help_text, account_name, notes):
    """What the demo step is about to do, in words: the workspace, the two models and who becomes Admin. The names are read from the usage text of the script,
    so that they stay what the script says; when it does not give them, the lines say so in general terms."""
    models = re.search(r'Builds "([^"]+)" and "([^"]+)"', help_text)
    default = re.search(r'--workspace-name[^\n]*\(default "([^"]+)"\)', help_text)
    what = f'the semantic models "{models.group(1)}" and "{models.group(2)}"' if models else "the two Aurora Retail demo models"
    if p["demo_workspace_name"] and option_in_help(help_text, "--workspace-name"):
        where = f'the Fabric workspace "{p["demo_workspace_name"]}"'
    elif default:
        where = f'the Fabric workspace "{default.group(1)}" (the default name of the script)'
    else:
        where = "the Fabric workspace that the script names by default"
    who = f"the account signed in now ({account_name})" if account_name else "the account signed in now"
    return [f"The demo step builds {what} in {where}, refreshes them and checks them.",
            f"A workspace of that name that does not exist yet is created by {who}, which becomes its Admin; nobody else is added. A workspace that exists is used as it is.",
            *notes]


def do_demo_models(p):
    """The optional demo models (mode deploy). The script may not exist in the version of the repository that was downloaded, and an older version of it may lack
    options: only the options that its usage text names are passed."""
    if not (REPO_DIR / "scripts" / "demo-models.mjs").is_file():
        say(f"scripts/demo-models.mjs is not in {p['repo']} at {p['ref']}, so there are no demo models to build. Nothing was done.")
        return
    heading("Demo models: node scripts/demo-models.mjs")
    usage = run(["node", "scripts/demo-models.mjs", "--help"], "scripts/demo-models.mjs --help", cwd=REPO_DIR, quiet=True, check=False)
    help_text = "\n".join(usage.lines) if usage.code == 0 else ""
    command, notes = demo_command(p, help_text, None if p["fabric_capacity_name"] else deployment_capacity(p))
    account = account_json() or {}
    for line in demo_plan_lines(p, help_text, account.get("user", {}).get("name", ""), notes):
        say(line)
    run(command, "scripts/demo-models.mjs", cwd=REPO_DIR)


def try_demo_models(p):
    """Section 6 of the notebook. The demo models are an extra: when they fail, the deployment before them is complete and the app works, so the failure is
    shown and returned instead of stopping the notebook before its summary, which gives the address of the app. Returns "" when the models were built."""
    try:
        do_demo_models(p)
    except Exception as error:
        say("")
        say(f"[WARNING] The demo models were not built: {str(error).splitlines()[0]}")
        say("The deployment itself is complete: the summary below gives the address of the app, and says how to try the demo models again.")
        return str(error)
    return ""


def state_facts(environment):
    """The facts of a deployment that are safe to show. The state file also holds the client secret of the Foundry service principal, so it is read
    for these fields only and never printed as a whole."""
    file = state_file(environment)
    if not file.is_file():
        return {}
    state = json.loads(file.read_text(encoding="utf-8"))
    rayfin, sign_in_app, principal = state.get("rayfin", {}), state.get("userSignIn", {}), state.get("servicePrincipal", {})
    facts = {"state_file": str(file), "app": rayfin.get("portalUrl"), "workspace_id": rayfin.get("workspaceId"), "model_writes": state.get("modelWrites"),
             "resource_group": state.get("azure", {}).get("resourceGroupName")}
    if principal.get("tenantId") and sign_in_app.get("clientId"):
        facts["consent_url"] = f"https://login.microsoftonline.com/{principal['tenantId']}/adminconsent?client_id={sign_in_app['clientId']}"
    return facts


def teardown_command(environment):
    """The command that removes a deployment. It is shown as text; this notebook never runs it."""
    return f"node scripts/teardown.mjs --environment {environment} --yes"


def summary_lines(p, facts, deploy_output, demo_failure=""):
    """The closing text for the mode that ran. It builds the lines; the cell prints them. demo_failure is what stopped the demo models, or "" when they were not asked for or were built."""
    environment = p["environment"]
    if p["mode"] == "check":
        return ["The check found no problem and nothing was created.", 'To deploy, set mode = "deploy" in the parameters cell and select Run all again.']
    if p["mode"] == "update-agents":
        return [f"The Foundry Skills and agents of the environment {environment} are up to date.", 'To update the app as well, run again with mode = "deploy".']
    lines = [f"The environment {environment} is deployed (or brought up to date)."]
    if facts.get("app"):
        lines.append(f"  App address:        {facts['app']}")
    if facts.get("workspace_id"):
        lines.append(f"  Fabric workspace:   {facts['workspace_id']}")
    if facts.get("resource_group"):
        lines.append(f"  Azure resource group: {facts['resource_group']}")
    if facts.get("consent_url"):
        lines += ["  Sign-in approval:   a tenant administrator approves the app's sign-in once (skip this when the report below says consent is in place):",
                  f"                      {facts['consent_url']}"]
    if demo_failure:
        lines += ["", "Demo models: NOT built. The deployment above is complete and the app works without them. What stopped them:",
                  f"  {demo_failure.splitlines()[0]}",
                  "  The output of section 6 above says why. To try them again without deploying again, run a new cell in this session with:   do_demo_models(p)",
                  "  (fabric_capacity_name names the capacity of the demo workspace, demo_workspace_name its name.)"]
    closing = [index for index, line in enumerate(deploy_output) if line.startswith("Done.")]
    if closing:
        lines += ["", "What the deployment script reported at its end:"] + deploy_output[closing[-1]:]
    lines += [
        "",
        "Where the state of the deployment is kept:",
        f"  {facts.get('state_file', state_file(environment))}",
        "  It holds the client secret of the Foundry service principal, is not printed anywhere, and lives only in this session: it is gone when the session ends.",
        "",
        "To update: run this notebook again with mode = \"deploy\" and the same parameters (in this session, mode = \"update-agents\" updates only the agents).",
        "To remove everything this deployment created (not run by this notebook), in this same session run the command below in a new cell with",
        "  run([\"node\", \"scripts/teardown.mjs\", \"--environment\", \"" + environment + "\", \"--yes\"], \"teardown\", cwd=REPO_DIR)",
        f"which is the command {teardown_command(environment)} in the project folder. Add --delete-workspace to delete the workspace it created too.",
    ]
    return lines


def selftest_report(p):
    """The compact diagnostics report of the self-test."""
    failed = [result for result in RESULTS if not result["ok"]]
    lines = [f"SELFTEST {'PASSED' if not failed else 'FOUND ' + str(len(failed)) + ' PROBLEM(S)'} after {int(time.time() - STARTED)} s",
             "runtime: " + runtime_facts(),
             "notebookutils: " + ("present" if notebook_utils() is not None else "absent")]
    for result in RESULTS:
        seconds = f" [{result['seconds']} s]" if result["seconds"] is not None else ""
        lines.append(f"{'ok' if result['ok'] else 'FAILED'} {result['step']}: {result['detail']}{seconds}")
    return "\n".join(lines)


def finish_selftest(p):
    """Ends the self-test with its report, shown in the output. The way it ends is the verdict, because that is what a job can be asked for: a self-test
    that found a problem raises an error with the report as its message, so the job fails; one that passed inside Fabric ends with the report as the exit
    value of the run (notebookutils.notebook.exit), so the job completes; outside Fabric a pass also raises, since there is no run to end."""
    report = selftest_report(p)
    say("\n" + report)
    utils = notebook_utils()
    if utils is not None and all(result["ok"] for result in RESULTS):
        utils.notebook.exit(report)
    raise RuntimeError(report)


# %% [markdown]
# ## 1. The parameters and this session
#
# Checks the parameters (a wrong value stops the notebook here, before anything is done), prepares the folders of this session and looks at what the
# session can reach.

# %%
p = read_parameters(globals())
heading("Parameters")
show_parameters(p)
prepare_session()
heading("This session")
say(runtime_facts())
say(f"Folder of this notebook's work: {WORK}")
attempt(p, "outbound", check_outbound)

# %% [markdown]
# ## 2. The project
#
# Takes the project from the zip in `source_zip` (a zip uploaded to the Resources of this notebook, such as `builtin/<name>.zip`, or a file of a lakehouse), or, when
# that is blank, downloads the repository at `ref` as a zip from GitHub (the way FUAM's deployment notebook does), and unpacks it. Running this again in the same
# session keeps the folder when the version is the same, with its deployment state and installed dependencies. The app's own dependencies are installed by the
# project's scripts (`npm ci` in `rayfin-app`), so the notebook does not do it.

# %%
attempt(p, "repository", download_repo, p)

# %% [markdown]
# ## 3. The tools
#
# The project's scripts need Node.js 20, 22 or 24, the Azure CLI 2.50 or newer and azd 1.37 or newer. A tool that is already installed and recent enough
# is used as it is. Otherwise it is installed in a folder of this session, without administrator rights: Node.js from the portable archive of nodejs.org
# (its checksum is checked), the Azure CLI with pip into its own environment, azd from Microsoft's release archive. A rerun in the same session reuses them.

# %%
attempt(p, "node", ensure_node)
attempt(p, "azure-cli", ensure_azure_cli)
attempt(p, "azd", ensure_azd)

# %% [markdown]
# ## Self-test (`mode = "selftest"`)
#
# Without a sign-in: starts every script of the project with `--help`, starts a device-code sign-in only to see that a code is issued, and then shows the
# report: the runtime, the versions and the seconds each step took. The way the run ends is the verdict: a self-test that passes ends the run with the
# report as its exit value, so a job that runs this notebook completes; one that found a problem ends with an error whose message is the report, so the
# job fails. In every other mode this cell does nothing.

# %%
if p["mode"] == "selftest":
    attempt(p, "scripts", check_scripts_load)
    attempt(p, "device-code", probe_device_code)
    finish_selftest(p)
else:
    say("Not the self-test: nothing to do here.")

# %% [markdown]
# ## 4. Sign in
#
# Prints a code and an address: open the address, enter the code, sign in with the account that has the rights listed at the top. Nothing is done with
# your account except what the next cell does with the project's scripts. azd needs no sign-in of its own: the scripts configure it to use this Azure
# CLI account, in a profile inside the project folder, so your other azd settings are not touched. A tenant that blocks the device-code flow can use the
# service principal sign-in described at the top.

# %%
if p["mode"] == "selftest":
    say("The self-test does not sign in.")
else:
    attempt(p, "sign-in", sign_in, p)

# %% [markdown]
# ## 5. Run the mode
#
# `check` reads only. `deploy` runs the checks, then step 1, then step 2, and shows their output as it arrives; it stops at the first step that fails,
# with that script's own message, and running it again continues where it stopped.

# %%
deploy_output = []
if p["mode"] == "check":
    problems = do_check(p)
    if problems:
        raise StepFailed("The check found problems in: " + ", ".join(problems) + ". The lines above say what to fix; then run again.")
elif p["mode"] == "deploy":
    deploy_output = do_deploy(p)
elif p["mode"] == "update-agents":
    do_update_agents(p)

# %% [markdown]
# ## 6. Demo models (optional)
#
# With `build_demo_models = True`, and only after a deployment (`mode = "deploy"`), runs the demo-models script of the downloaded repository
# (`node scripts/demo-models.mjs`), if that version of the repository has it. It builds the two Aurora Retail semantic models in a Fabric workspace, and the
# output says which workspace and which models. The account that signed in creates the workspace and becomes its Admin; nobody else is added.
# The demo workspace is created on the capacity of the deployment: `fabric_capacity_name`, when it is set, is passed as `--capacity`, and otherwise the capacity that
# the app's workspace is on is passed as `--capacity-id`. `demo_workspace_name`, when it is set, is passed as `--workspace-name`. An older version of the script that has
# no such option is run without it, and the output says so. The models are an extra: when they fail, the deployment is complete, so this cell shows a warning
# instead of an error and the summary below still gives the address of the app.

# %%
demo_failure = ""
if p["build_demo_models"] and p["mode"] == "deploy":
    demo_failure = try_demo_models(p)
elif p["build_demo_models"]:
    say('build_demo_models only applies to mode = "deploy"; nothing was done.')
else:
    say("build_demo_models is False; nothing to do.")

# %% [markdown]
# ## 7. Summary

# %%
heading("Summary")
for line in summary_lines(p, state_facts(p["environment"]) if p["mode"] == "deploy" else {}, deploy_output, demo_failure):
    say(line)
