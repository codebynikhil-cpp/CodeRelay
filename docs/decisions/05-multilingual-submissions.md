# Compiled execution, input transport and recovery

## Run GCC inside the job container

A compiled language introduces a build step that consumes resources and reads user-controlled source. The same non-root container covers GCC and the resulting program. The worker sets one timer before the container processes its payload. Source and linker output live on the 32 MiB tmpfs. Linux mounts this tmpfs with noexec. The launcher copies the ELF into an anonymous memory file and executes it by descriptor. The C++ memory limit includes compiler processes, temporary files and this copy.

The trusted image receives the language in its fixed entrypoint. Python and Node exec their interpreter with fixed arguments. GCC receives a fixed argument vector and sends diagnostics to stderr. Before a C++ program starts, the launcher writes one byte to stdout. `R` enters the runtime phase. On compiler failure it writes `F` and exits with the compiler status. The worker consumes exactly the first byte, then streams all program output literally. A user program's first printed `F` therefore remains ordinary output. C++ compilation failures use the existing SYNTAX_ERROR category and an explicit compilation message, including link failures.

## Send two lengths followed by two byte strings

The worker writes an eight-byte header (unsigned big-endian 32-bit source length, then input length), UTF-8 source, and UTF-8 input to Docker stdin, then closes the pipe. Separate lengths work with trailing newlines, empty strings, Unicode and shell punctuation. A bounded decoder rejects short headers, excessive lengths, missing bytes and trailing data. Each field is capped at 256 KiB on the wire. The gateway enforces the tighter configured stdin limit and the original 65,536-character source limit. PostgreSQL text storage excludes NUL.

The launcher writes source to a fixed filename, copies input to an anonymous temporary file, rewinds it and duplicates its descriptor onto fd 0. Compilation gets an empty input device. The user's process inherits fd 0 at offset zero. No source or input enters a command line. The design adds a Python launcher to the JavaScript and compiler images in exchange for one shared protocol implementation.

## Recover input along with source

The gateway inserts stdin in the same submission row as the source before queueing. Legacy database rows receive an empty string from the additive migration. Existing queue entries can omit stdin. Retries and reaper recovery copy the job payload, both dead-letter constructors preserve input, and startup reconstruction selects it from PostgreSQL. The results transaction and processing-list acknowledgement retain their existing order.

## Keep telemetry outside program output

The Compose worker reads container memory through the existing Docker proxy. It samples while the container exists and stops when the Docker child closes. The highest observed cgroup usage can miss a short-lived peak or the whole run. In that case the API can return null. This avoids interpreting ordinary program text as memory metadata.
