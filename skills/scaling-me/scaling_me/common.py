import hashlib
import json
import os
import tempfile
from pathlib import Path


def require(condition, message):
    if not condition:
        raise ValueError(str(message))


def read(path):
    return json.loads(Path(path).read_bytes())


def save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False) as f:
        try:
            json.dump(value, f, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
            f.write("\n")
        except BaseException:
            Path(f.name).unlink()
            raise
    os.replace(f.name, path)


def sha(path):
    h = hashlib.sha256()
    with Path(path).open("rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def state_path():
    return Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")) / "scaling-me" / "local.json"
