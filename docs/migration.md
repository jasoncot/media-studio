# Moving Studio out of Chat Bridge

Media Studio was extracted from [Chat Bridge at ec3267ba](https://github.com/jasoncot/google-chrome-plugin-chat-bridge/tree/ec3267ba630340906094ba0147b15bf8538a4c4e/studio-media-server).
The original `studio-media-server/` directory is now the repository root. Its package name, runtime pins and service name are unchanged. The extracted history contains Studio code and selected Studio documents. Commit IDs changed because the paths and file selection changed.

The [roadmap](superpowers/plans/2026-10-30-studio-media-roadmap.md), [setup wizard story](specifications/USER_STORIES.md) and [manual checks](manual-testing/) are local. In historical plans and acceptance records, drop the `studio-media-server/` prefix from file paths and run package commands from this root. Old commit IDs refer to the original repository.

## Existing Docker installation

The repository move transfers source only. Keep the current service running from its original checkout until you are ready to switch. A fresh checkout has no credentials or studio data.

Compose normally derives the project name from the directory. The original project `studio-media-server` uses the volume `studio-media-server_studio-data`. A new project called `media-studio` would normally create a separate volume. Check your actual names before switching.

1. From the original deployment, record the Compose project name, configuration files and volume. Preserve the existing environment file, studio UUID, credentials, image and a verified backup. Finish running jobs before replacing an image. Interrupted jobs require the recorded worker runtime.
2. For an existing deployment, use its private environment file. Keep the same project name with `COMPOSE_PROJECT_NAME=studio-media-server` in the new checkout’s ignored `.env` or use `-p studio-media-server` on every Compose command. Preserve any AppArmor override, LAN bindings and other existing settings. Never generate a replacement UUID for an existing data volume.
3. Verify the resolved volume and the service identity with read-only commands before starting anything. The example assumes the original default project name and a configured local `.env`.

```sh
docker compose -p studio-media-server config --quiet
docker compose -p studio-media-server ps
docker volume inspect studio-media-server_studio-data --format '{{.Name}}'
```

4. At the planned cutover, use one checkout to manage the service. Reuse the existing image first if jobs depend on it. Check service health and the expected batches before rebuilding or retiring the old checkout. Never run two owners of the same data directory or use `down --volumes` during the migration.

For a new, independent installation use the [setup instructions](../README.md#requirements-and-setup) with its own identity, storage, and available port.
