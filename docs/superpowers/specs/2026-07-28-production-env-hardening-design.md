# Production Environment Hardening Design

## Scope

Complete the production Compose environment for `nexus.zhangxingyun.me` without exposing credentials in source control or command output.

## Configuration

The production environment file will define a new high-entropy `METRICS_TOKEN`, an independent Grafana administrator password, `GRAFANA_ADMIN_USER=admin`, `GRAFANA_PORT=3001`, and `BACKGROUND_JOB_CONCURRENCY=4`.

Because all public Web traffic reaches the application through a trusted reverse proxy, it will also define `AUTH_TRUST_PROXY=true`. `docker-compose.yml` will pass that variable exclusively to the `web` service so authentication rate limiting and audit events use the proxy-supplied client address. The database, worker, collaboration, upload, and public URL configuration remain unchanged.

## Safety

Generated secret values are written only to the ignored production environment file and are not printed or committed. Previously exposed database, authentication, credential-key, and SMTP secrets require separate rotation in their owning systems; changing this file alone cannot rotate those live credentials safely.

## Verification

Add a Compose configuration regression test for the Web service's `AUTH_TRUST_PROXY` forwarding. Validate the production file with `docker compose --env-file .env.production config --quiet` and run the focused test.
