### Security

- Cleared two new npm advisories in build and test tooling: Vite 8.3.5 → 8.3.8
  (critical, [GHSA-p4f5-76q4-ffq7](https://github.com/advisories/GHSA-p4f5-76q4-ffq7):
  remote code execution through a network-exposed development server) and
  parse5 8.0.1 → 8.1.1, which the test environment (jsdom) uses (high,
  [GHSA-wp8c-jm64-5g84](https://github.com/advisories/GHSA-wp8c-jm64-5g84):
  denial of service).
