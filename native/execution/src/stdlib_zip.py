# morph0 stdlib zipper (native/execution/src/stdlib_zip.py), run INSIDE the CPython WASI guest by
# `morph0-execution-tool build-stdlib` (plan A1 §2). /python is the release's source tree
# (lib/python3.14), /outputs the destination. Writes /outputs/python314.zip: ZIP_STORED, because
# the guest has no zlib and zipimport can only read stored entries; unchecked-hash .pyc compiled
# by this exact guest (optimize=0 keeps asserts and docstrings); fixed mtimes and sorted entries,
# so two builds give the same bytes.
import importlib.util, os, zipfile
from importlib._bootstrap_external import _code_to_hash_pyc

root = '/python/lib/python3.14'
skip = {'site-packages', 'lib-dynload', '__pycache__', 'idlelib', 'tkinter', 'turtledemo',
        'ensurepip', 'venv', 'test', 'pydoc_data'}
n = 0
with zipfile.ZipFile('/outputs/python314.zip', 'w', zipfile.ZIP_STORED) as z:
    for d, dirs, files in os.walk(root):
        dirs[:] = sorted(x for x in dirs if x not in skip)
        for f in sorted(files):
            if not f.endswith('.py'):
                continue
            p = os.path.join(d, f)
            rel = os.path.relpath(p, root)
            with open(p, 'rb') as fh:
                src = fh.read()
            code = compile(src, rel, 'exec', dont_inherit=True, optimize=0)
            data = _code_to_hash_pyc(code, importlib.util.source_hash(src), checked=False)
            z.writestr(zipfile.ZipInfo(rel[:-3] + '.pyc', (1980, 1, 1, 0, 0, 0)), bytes(data))
            n += 1
print(n)
