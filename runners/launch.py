"""Read one bounded binary job from fd 0, then replace this process with the program."""
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile


def unpack(stream):
    header = stream.read(8)
    if len(header) != 8:
        raise ValueError("missing job header")
    source_size, input_size = struct.unpack(">II", header)
    if not 0 < source_size <= 262144 or input_size > 262144:
        raise ValueError("invalid job length")
    source = stream.read(source_size)
    data = stream.read(input_size)
    if len(source) != source_size or len(data) != input_size or stream.read(1):
        raise ValueError("invalid job frame")
    return source, data


def main(language):
    source, data = unpack(sys.stdin.buffer)
    os.chdir("/tmp")
    extension = {"python": "py", "javascript": "js", "cpp": "cpp"}[language]
    path = Path(f"/tmp/main.{extension}")
    path.write_bytes(source)
    with tempfile.TemporaryFile() as program_input:
        program_input.write(data)
        program_input.seek(0)
        os.dup2(program_input.fileno(), 0)

    if language == "cpp":
        result = subprocess.run(["g++", "-std=c++17", "-O0", str(path), "-o", "/tmp/program"],
                                stdin=subprocess.DEVNULL, stdout=sys.stderr)
        if result.returncode:
            os.write(1, b"F")
            return result.returncode if result.returncode > 0 else 128 - result.returncode
        # /tmp stays noexec. Linux can launch the compiled ELF by anonymous fd.
        fd = os.memfd_create("coderelay-program")
        with open("/tmp/program", "rb") as binary, os.fdopen(os.dup(fd), "wb") as target:
            shutil.copyfileobj(binary, target)
        os.write(1, b"R")
        os.execve(fd, ["program"], os.environ)
    elif language == "python":
        os.execvp("python3", ["python3", "-u", str(path)])
    else:
        os.execvp("node", ["node", str(path)])


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
