# Media Studio development

Run commands from the repository root. Use the Node 24 release in `.nvmrc` and install dependencies with `npm ci`.

## Project layout

- `src/` contains the operator API, SQLite storage, intake, import, analysis, and review services.
- `ui/src/` contains the React review application. Keep shared API types in `shared/`.
- `python/studio_vision/` contains the vision workers. Runtime pins and provisioning notes live in `runtime/`.
- `scripts/` contains build and verification commands. Compose and the Dockerfile live at the root.
- `docs/` contains the roadmap, proposals, specifications, decisions and manual checks. See [migration notes](docs/migration.md) for paths in historical documents.

## Checks

Use focused Vitest or Python tests while editing. For a full local check, run the commands below.

```sh
npm run typecheck
npm run typecheck:ui
npm run typecheck:browser
npm run lint
npm test
npm run test:ui
python3 -m unittest discover -s python/tests
npm run build
```

Run `node scripts/check-compose-config.mjs` for packaging changes. The README covers separate browser and isolated worker tests with additional host requirements. Record manual checks under `docs/manual-testing/`, marking unperformed checks pending.

## Service boundaries

Use temporary data directories and synthetic fixtures for tests. Keep credentials, uploaded archives, private media, model installations, database files and backups out of Git. Keep the existing runtime available for interrupted jobs. Check the Compose project and volume before changing an existing deployment.
