FROM node:24.15.0-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY test ./test
RUN npm run build && npm prune --omit=dev

FROM eclipse-temurin:21.0.13_9-jdk-jammy AS jdk

FROM node:24.15.0-bookworm-slim
ARG CLANGD_PACKAGE_VERSION=1:14.0-55.7~deb12u1
ARG CLANGD_VERSION=1:14.0.6-12
ARG PYRIGHT_VERSION=1.1.414
ARG TYPESCRIPT_LANGUAGE_SERVER_VERSION=6.1.0
ARG TYPESCRIPT_VERSION=6.0.3
ARG NODE_TYPES_VERSION=24.10.0
ARG JDTLS_URL=https://download.eclipse.org/jdtls/milestones/1.46.1/jdt-language-server-1.46.1-202504011455.tar.gz
ARG KOTLIN_LANGUAGE_SERVER_VERSION=1.3.13
ARG DOTNET_VERSION=10.0.400
ARG CSHARP_LS_VERSION=0.28.0

ENV JAVA_HOME=/opt/java/openjdk \
    DOTNET_ROOT=/opt/dotnet \
    DOTNET_CLI_TELEMETRY_OPTOUT=1 \
    DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1 \
    PATH=/opt/java/openjdk/bin:/opt/dotnet:/opt/dotnet-tools:$PATH
COPY --from=jdk /opt/java/openjdk /opt/java/openjdk

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       ca-certificates curl unzip python3 gcc g++ \
       "clangd=${CLANGD_PACKAGE_VERSION}" "clangd-14=${CLANGD_VERSION}" \
       libicu72 libssl3 zlib1g libgssapi-krb5-2 libstdc++6 \
    && rm -rf /var/lib/apt/lists/*

RUN npm install --global \
      "pyright@${PYRIGHT_VERSION}" \
      "typescript-language-server@${TYPESCRIPT_LANGUAGE_SERVER_VERSION}" \
      "typescript@${TYPESCRIPT_VERSION}" \
    && npm install --prefix /opt/node-types --omit=dev "@types/node@${NODE_TYPES_VERSION}" \
    && test -f /usr/local/lib/node_modules/typescript/lib/tsserver.js \
    && npm cache clean --force

RUN mkdir -p /opt/jdtls /opt/kotlin \
    && curl --fail --location --retry 3 "$JDTLS_URL" -o /tmp/jdtls.tar.gz \
    && tar -xzf /tmp/jdtls.tar.gz -C /opt/jdtls \
    && curl --fail --location --retry 3 \
      "https://github.com/fwcd/kotlin-language-server/releases/download/${KOTLIN_LANGUAGE_SERVER_VERSION}/server.zip" \
      -o /tmp/kotlin.zip \
    && unzip -q /tmp/kotlin.zip -d /opt/kotlin \
    && chmod +x /opt/kotlin/server/bin/kotlin-language-server \
    && ln -s /opt/kotlin/server/bin/kotlin-language-server /usr/local/bin/kotlin-language-server \
    && rm /tmp/jdtls.tar.gz /tmp/kotlin.zip

COPY docker/jdtls /usr/local/bin/jdtls
RUN chmod +x /usr/local/bin/jdtls

RUN curl --fail --location --retry 3 https://dot.net/v1/dotnet-install.sh \
      -o /tmp/dotnet-install.sh \
    && bash /tmp/dotnet-install.sh --version "$DOTNET_VERSION" --install-dir /opt/dotnet \
    && dotnet tool install csharp-ls --tool-path /opt/dotnet-tools --version "$CSHARP_LS_VERSION" \
    && rm /tmp/dotnet-install.sh \
    && rm -rf /root/.nuget /root/.dotnet

ARG RUST_VERSION=1.75.0
RUN export RUSTUP_HOME=/opt/rust/rustup CARGO_HOME=/opt/rust/cargo \
    && curl --fail --location --retry 3 https://sh.rustup.rs -o /tmp/rustup-init.sh \
    && sh /tmp/rustup-init.sh -y --no-modify-path --profile minimal \
      --default-toolchain "$RUST_VERSION" --component rust-src --component rust-analyzer \
    && ln -s "$("$CARGO_HOME/bin/rustup" run "$RUST_VERSION" rustc --print sysroot)" /opt/rust/toolchain \
    && chmod -R a+rX /opt/rust \
    && rm /tmp/rustup-init.sh
ENV PATH=/opt/rust/toolchain/bin:$PATH

WORKDIR /app
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist/src ./dist/src
ENV NODE_ENV=production \
    LSP_HOST=0.0.0.0 \
    LSP_PORT=3001 \
    LSP_TEMP_ROOT=/tmp/lsp \
    LSP_JAVASCRIPT_TYPE_ROOTS='["/opt/node-types/node_modules/@types"]'
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD ["node", "--input-type=module", "-e", "const r = await fetch('http://127.0.0.1:' + (process.env.LSP_PORT || 3001) + '/healthz'); process.exit(r.ok ? 0 : 1)"]
CMD ["node", "dist/src/server.js"]
