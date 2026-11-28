# Discovery helper retired

Plex Librarian now collects scoped evidence from Plex, Sonarr/Radarr and
qBittorrent and asks those services to perform authorized deletion. New installs
need only the Librarian container and its persistent app-data volume. There is no
helper pairing, Docker socket, host namespace or media-path setup.

Use [the single-container release Compose file](../compose.yaml) or the repository's
[Unraid template](../../plex-librarian.xml). Service credentials and Arr library
assignments remain in **Settings → Media connections**.

## Retire an existing helper

1. Back up your Librarian configuration and database. Keep the existing volume
   or host directory mounted at `/data` when updating the Librarian container.
2. Stop the separate `plex-librarian-discovery` container. In Unraid, disable
   its autostart. In Compose, remove the helper service from the stack definition
   so the next deployment cannot restart it.
3. Remove the old `/discovery` mount from the Librarian container configuration
   and apply the update. Preserve your existing database and download-folder mounts.
4. Open Librarian and verify your libraries, operation history, and connections
   under **Settings → Media connections** before removing the stopped helper.
