# Security

Please do not open a public issue for a security problem. Report it privately through this repository's "Report a vulnerability" button (Security tab), with the steps to reproduce it.

What the server protects: a key reads and writes only what it was granted. A key made by `first-key` has full administrator access, so treat it like a password.

The server listens on 127.0.0.1 only. Your memories stay in Docker volumes on your machine; if you set a model endpoint, memory text is sent to that endpoint. The generated database password, Redis password and root key stay in the `memory_secrets` volume and are never written to `.env` or to a log.
