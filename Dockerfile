FROM node:22-bookworm-slim

# procps: partition uses `ps`
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates procps \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g @anthropic-ai/claude-code

COPY . /opt/partition
RUN chmod +x /opt/partition/src/cli.mjs \
 && ln -s /opt/partition/src/cli.mjs /usr/local/bin/partition \
 && mkdir -p /work && chown node:node /work

USER node
ENV PARTITION_PROJECTS_DIR=/work
RUN claude plugin marketplace add /opt/partition \
 && claude plugin install partition@partition

WORKDIR /work
EXPOSE 8765
CMD ["node", "/opt/partition/src/scheduler/serve.mjs"]
