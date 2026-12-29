FROM rust:1.87-slim-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock LICENSE ./
COPY crates/ crates/
COPY apps/ apps/
COPY docs/examples/BTN-BB-Js8h4c.json docs/examples/BTN-BB-Js8h4c.json
COPY docs/examples/multiway.json docs/examples/multiway.json
COPY docs/examples/BB-replay.json docs/examples/BB-replay.json
COPY docs/examples/river-response.json docs/examples/river-response.json
COPY docs/examples/preflop-library.json docs/examples/preflop-library.json
COPY packaging/ packaging/
RUN set -eux; \
    target="$(uname -m)-unknown-linux-musl"; \
    rustup target add "$target"; \
    RUSTFLAGS="-C linker=rust-lld" cargo build --release --locked -p pokerlab --target "$target"; \
    mkdir -p /out/notices; \
    cp "target/$target/release/pokerlab" /out/; \
    /out/pokerlab --build-preflop-library docs/examples/preflop-library.json --preflop-library /out/preflop-library; \
    /out/pokerlab --verify-preflop-library /out/preflop-library; \
    cp LICENSE /out/; \
    cp packaging/musl-COPYRIGHT.txt /out/notices/; \
    for dir in "$CARGO_HOME"/registry/src/*/*; do \
        name="$(basename "$dir")"; mkdir -p "/out/notices/$name"; \
        find "$dir" -maxdepth 1 -type f \
            \( -iname 'license*' -o -iname 'notice*' -o -iname 'copying*' -o -iname 'copyright*' \) \
            -exec cp '{}' "/out/notices/$name/" \; ; \
    done; \
    std="$(rustc --print sysroot)/share/doc/rust"; \
    if [ -f "$std/COPYRIGHT-library.html" ]; then cp "$std/COPYRIGHT-library.html" /out/notices/; fi; \
    if [ -d "$std/licenses" ]; then cp -R "$std/licenses" /out/notices/; fi

FROM scratch
COPY --from=build /out/ /
USER 65532:65532
EXPOSE 8787
ENTRYPOINT ["/pokerlab"]
CMD ["--bind","0.0.0.0:8787"]
