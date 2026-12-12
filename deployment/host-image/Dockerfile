# Patrol sandbox image: the harness CLIs, git and patrol-run. Versions come from deployment/versions.lock.yaml.
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
ARG CLAUDE=2.1.327 CODEX=0.170.0 OPENCODE=2.0.32 PI=1.5.2 GROK=1.0.98 AGY=1.5.23
USER root
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends git procps ca-certificates curl iproute2 nftables \
 && rm -rf /var/lib/apt/lists/*
RUN groupadd -g 1000660000 sandbox && useradd -m -d /sandbox -u 1000660000 -g sandbox sandbox
# The GitHub provider injects GIT_TOKEN as a placeholder; the gateway swaps it for the read-only token.
RUN git config --system credential.helper \
    '!f() { [ "$1" = get ] || return 0; [ -n "$GIT_TOKEN" ] || return 0; printf "username=%s\npassword=%s\n" "${GIT_USERNAME:-x-access-token}" "$GIT_TOKEN"; }; f'
RUN npm install -g --no-audit --no-fund "@anthropic-ai/claude-code@${CLAUDE}" "@openai/codex@${CODEX}" \
      "@opencode/cli@${OPENCODE}" "@earendil-works/pi-coding-agent@${PI}" && npm cache clean --force
# Grok is a pinned ELF, not an npm package. The image is arm64, as `architecture` in versions.lock.yaml says.
RUN curl -fsSL -o /tmp/grok.gz "https://x.ai/cli/grok-${GROK}-linux-aarch64.gz" \
 && gzip -dc /tmp/grok.gz > /usr/local/bin/grok \
 && chmod 755 /usr/local/bin/grok \
 && rm -f /tmp/grok.gz \
 && grok --version | grep -q "${GROK}"
# Antigravity CLI is a pinned ELF (linux arm64). The archive member is `antigravity`.
# The build id is the public manifest for this version; the sha512 is checked before install.
RUN curl -fsSL -o /tmp/agy.tgz "https://storage.googleapis.com/antigravity-public/antigravity-cli/${AGY}-4790387785728000/linux-arm/cli_linux_arm64.tar.gz" \
 && echo "88cae256113f33260a6bff218c23e69724f07d2e62a50637b0195b5082abd73e7d2189fde58ed7ee8d6014b1720e71feab529f9a3579ddc26834c3c9eeeaa4e3  /tmp/agy.tgz" | sha512sum -c - \
 && mkdir -p /tmp/agy-extract \
 && tar -xzf /tmp/agy.tgz -C /tmp/agy-extract \
 && mv /tmp/agy-extract/antigravity /usr/local/bin/agy \
 && chmod 755 /usr/local/bin/agy \
 && rm -rf /tmp/agy.tgz /tmp/agy-extract \
 && agy --version | grep -q "${AGY}"
# Toolchain of the served repositories (deployment/versions.lock.yaml, `toolchain`). Python comes from uv, at build
# time only: inside the sandbox uv never downloads an interpreter.
COPY --from=oven/bun:1.4.0-slim /usr/local/bin/bun /usr/local/bin/bun
COPY --from=ghcr.io/astral-sh/uv:0.12.19 /uv /uvx /usr/local/bin/
ENV UV_PYTHON_INSTALL_DIR=/opt/uv/python UV_PYTHON_DOWNLOADS=never UV_LINK_MODE=copy
RUN ln -s /usr/local/bin/bun /usr/local/bin/bunx \
 && UV_PYTHON_DOWNLOADS=automatic uv python install 3.12.14 \
 && ln -s "$(uv python find 3.12.14)" /usr/local/bin/python3 \
 && chmod -R a+rX /opt/uv \
 && bun --version && uv --version && python3 --version
# Lint tool of the served repositories, in the sandbox user's own cache: `uvx ruff@…` then needs no registry and
# no variable (OpenShell does not pass the image's ENV into the sandbox).
RUN su sandbox -c 'HOME=/sandbox uvx ruff@0.14.0 --version'
COPY policy.yaml /etc/openshell/policy.yaml
COPY codex-auth.sh /etc/profile.d/codex-auth.sh
COPY grok-auth.sh /usr/local/bin/grok-auth
COPY grok-auth.sh /etc/profile.d/grok-auth.sh
COPY grok-wrap.sh /usr/local/bin/grok-wrap
COPY agy-auth.sh /usr/local/bin/agy-auth
COPY agy-auth.sh /etc/profile.d/agy-auth.sh
COPY agy-wrap.sh /usr/local/bin/agy-wrap
COPY patrol-run /usr/local/bin/patrol-run
# grok-wrap is the PATH entry. The ELF moves to libexec so the provider can allow the binary that connects.
RUN mkdir -p /usr/local/libexec \
 && mv /usr/local/bin/grok /usr/local/libexec/grok \
 && mv /usr/local/bin/grok-wrap /usr/local/bin/grok \
 && mv /usr/local/bin/agy /usr/local/libexec/agy \
 && mv /usr/local/bin/agy-wrap /usr/local/bin/agy \
 && chmod 0644 /etc/openshell/policy.yaml /etc/profile.d/codex-auth.sh /etc/profile.d/grok-auth.sh /etc/profile.d/agy-auth.sh \
 && chmod 0755 /usr/local/bin/patrol-run /usr/local/bin/grok /usr/local/bin/grok-auth /usr/local/bin/agy /usr/local/bin/agy-auth \
 && /usr/local/libexec/grok --version | grep -q "${GROK}" \
 && /usr/local/libexec/agy --version | grep -q "${AGY}"
WORKDIR /sandbox
CMD ["sleep", "infinity"]
