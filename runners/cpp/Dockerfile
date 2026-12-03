FROM alpine:3.22
RUN apk add --no-cache g++ musl-dev python3
RUN addgroup -g 2000 runner && adduser -D -u 2000 -G runner runner
COPY launch.py /app/launch.py
USER runner
ENTRYPOINT ["python3", "-I", "/app/launch.py", "cpp"]
