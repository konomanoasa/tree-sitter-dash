# tree-sitter-dash

[![CI](https://github.com/konomanoasa/tree-sitter-dash/actions/workflows/ci.yaml/badge.svg)](https://github.com/konomanoasa/tree-sitter-dash/actions/workflows/ci.yaml)
[![crates.io](https://img.shields.io/crates/v/tree-sitter-dash?color=ea7233)](https://crates.io/crates/tree-sitter-dash)
[![npm](https://img.shields.io/npm/v/tree-sitter-dash?color=ea7233)](https://www.npmjs.com/package/tree-sitter-dash)
[![pkg.go.dev](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fpkg.go.dev%2Fv1%2Fmodule%2Fgithub.com%2Fkonomanoasa%2Ftree-sitter-dash&query=%24.version&label=pkg.go.dev&color=ea7233)](https://pkg.go.dev/github.com/konomanoasa/tree-sitter-dash/bindings/go)
[![PyPI](https://img.shields.io/pypi/v/tree-sitter-dash?color=ea7233)](https://pypi.org/project/tree-sitter-dash/)
[![Swift Package Index](https://img.shields.io/github/v/tag/konomanoasa/tree-sitter-dash?sort=semver&label=swift%20package%20index&color=ea7233)](https://swiftpackageindex.com/konomanoasa/tree-sitter-dash)
[![Wasm](https://img.shields.io/github/v/release/konomanoasa/tree-sitter-dash?label=wasm&color=ea7233)](https://github.com/konomanoasa/tree-sitter-dash/releases/latest)

[Tree-sitter](https://tree-sitter.github.io/tree-sitter/) grammar for
the Debian Almquist Shell 0.5.13.6.

This grammar was written from scratch.

## Installation

```sh
npm install tree-sitter-dash
```

## Parsing Policy

[Parsing Policy](PARSING_POLICY.md)

## Development

```sh
npm ci
npm test
```

## Specification

[dash(1) Manual](https://manpages.debian.org/experimental/dash/dash.1.en.html)

## License

[MIT](LICENSE)
