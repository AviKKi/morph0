# morph0 bootstrap (native/execution/src/boot.py), passed to `python -c` before the Agent's code.
# wasi-libc starts with cwd "/" and ignores PWD, so chdir here makes relative paths resolve
# against /workspace (Morph0_Harness_Expansion_Spec.md §3.1). The Agent's code arrives as
# sys.argv[1]; it runs in a fresh __main__ module, registered in linecache as <python> so
# tracebacks show its lines, and this frame is trimmed from the traceback.
import os, sys, types, linecache
os.chdir('/workspace')
_src = sys.argv.pop(1)
linecache.cache['<python>'] = (len(_src), None, _src.splitlines(True), '<python>')
_main = types.ModuleType('__main__')
_main.__builtins__ = __builtins__
sys.modules['__main__'] = _main
del os, types, linecache
try:
    exec(compile(_src, '<python>', 'exec'), _main.__dict__)
except SystemExit:
    raise
except BaseException as _e:
    import traceback
    traceback.print_exception(type(_e), _e, _e.__traceback__.tb_next)
    sys.exit(1)
