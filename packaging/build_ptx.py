"""Regenerate the embedded PTX with NVIDIA NVRTC. No GPU needed at build time."""
import ctypes as c
import os
from pathlib import Path
import sys

root = Path(__file__).resolve().parents[1] / "crates/postflop-solver/src/cuda"
library = Path(sys.argv[1]).resolve()
if os.name == "nt":
    directory = os.add_dll_directory(str(library.parent))
    os.environ["PATH"] = str(library.parent) + os.pathsep + os.environ["PATH"]
    nvrtc = c.WinDLL(str(library))
else:
    nvrtc = c.CDLL(str(library))
program = c.c_void_p()
source = (root / "solve.cu").read_bytes()
opts = [b"--std=c++14", b"--gpu-architecture=compute_75", b"--fmad=false",
        b"--prec-div=true", b"--prec-sqrt=true"]
status = nvrtc.nvrtcCreateProgram(c.byref(program), source, b"solve.cu", 0, None, None)
if status:
    raise RuntimeError(f"nvrtcCreateProgram {status}")
try:
    status = nvrtc.nvrtcCompileProgram(program, len(opts), (c.c_char_p * len(opts))(*opts))
    size = c.c_size_t()
    nvrtc.nvrtcGetProgramLogSize(program,c.byref(size))
    log = c.create_string_buffer(size.value)
    nvrtc.nvrtcGetProgramLog(program,log)
    if log.value:
        print(log.value.decode(errors="replace"))
    if status:
        raise RuntimeError(f"nvrtcCompileProgram {status}")
    if nvrtc.nvrtcGetPTXSize(program,c.byref(size)):
        raise RuntimeError("nvrtcGetPTXSize")
    data = c.create_string_buffer(size.value)
    if nvrtc.nvrtcGetPTX(program,data):
        raise RuntimeError("nvrtcGetPTX")
    (root / "solve.ptx").write_bytes(data.value.replace(b"\r\n", b"\n"))
    print("PTX",len(data.value),"bytes")
finally:
    nvrtc.nvrtcDestroyProgram(c.byref(program))
