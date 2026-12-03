FROM rust:1.99.1@sha256:8a4e90c7946b74626488b1446f712c0fe0ed1a596cbd3d871684bc9c5433ae07 AS build
WORKDIR /src
# RUST-5: a preview supplies this registry in the build context. A normal ship can fetch from crates.io.
COPY . .
ENV SQLX_OFFLINE=true
RUN if [ -d .agc-cargo/registry ]; then mv .agc-cargo/registry "$CARGO_HOME/registry"; else cargo fetch --locked; fi
RUN --network=none cargo build --release --locked --offline

FROM debian:trixie-slim
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /src/target/release/api /src/target/release/jobs /usr/local/bin/
USER 65532:65532
CMD ["/usr/local/bin/api"]
