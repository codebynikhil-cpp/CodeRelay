FROM node:20-alpine
RUN apk add --no-cache python3
RUN addgroup -g 2000 runner && adduser -D -u 2000 -G runner runner
COPY launch.py /app/launch.py
USER runner
ENTRYPOINT ["python3", "-I", "/app/launch.py", "javascript"]
