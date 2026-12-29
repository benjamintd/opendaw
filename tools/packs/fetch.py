#!/usr/bin/env python3
"""Downloads the source recordings of a pack, and nothing else, into an empty folder.

    python3 -I tools/packs/fetch.py <pack> <recordings>
"""
import concurrent.futures
import io
import pathlib
import sys
import urllib.parse
import urllib.request
import zipfile

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from recipes import RECIPES, recordings  # noqa: E402


def get(url, span=None):
    request = urllib.request.Request(url, headers={"Range": f"bytes={span[0]}-{span[1]}"} if span else {})
    with urllib.request.urlopen(request, timeout=60) as response:
        if span and response.status != 206:
            raise OSError("the server ignores ranges")
        return response.read(), response.headers


class RemoteFile(io.RawIOBase):
    """A file on a web server, read in parts, so that a few files of a large ZIP can be taken."""

    BLOCK = 1 << 20

    def __init__(self, url):
        self.url, self.at, self.start, self.data = url, 0, 0, b""
        self.size = int(get(url, (0, 0))[1]["Content-Range"].split("/")[1])

    def seekable(self):
        return True

    def readable(self):
        return True

    def tell(self):
        return self.at

    def seek(self, offset, whence=0):
        self.at = offset + (0, self.at, self.size)[whence]
        return self.at

    def read(self, size=-1):
        end = self.size if size < 0 else min(self.size, self.at + size)
        if not (self.start <= self.at and end <= self.start + len(self.data)):
            last = min(self.size, max(end, self.at + self.BLOCK)) - 1
            self.data, self.start = get(self.url, (self.at, last))[0], self.at
        part = self.data[self.at - self.start: end - self.start]
        self.at = end
        return part


def main():
    recipe = RECIPES[sys.argv[1]]
    out = pathlib.Path(sys.argv[2])
    out.mkdir(parents=True, exist_ok=True)
    names = sorted({name for *_, name in recordings(recipe)})
    names = [name for name in names if not (out / name).exists()]
    source = recipe["source"]
    if source.endswith(".zip"):
        with zipfile.ZipFile(RemoteFile(source)) as archive:
            members = {member.rsplit("/", 1)[-1]: member for member in archive.namelist()}
            for name in names:
                (out / name).write_bytes(archive.read(members[name]))  # Checks the CRC.
    else:
        def fetch(name):
            (out / name).write_bytes(get(source + urllib.parse.quote(name))[0])
        with concurrent.futures.ThreadPoolExecutor(6) as pool:
            list(pool.map(fetch, names))
    print(f"{len(names)} files")


if __name__ == "__main__":
    main()
