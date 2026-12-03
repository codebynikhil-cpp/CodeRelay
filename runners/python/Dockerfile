FROM python:3.11-slim
RUN groupadd -g 2000 runner && useradd -u 2000 -g runner runner
COPY launch.py /app/launch.py
USER runner
ENTRYPOINT ["python3", "-I", "/app/launch.py", "python"]
