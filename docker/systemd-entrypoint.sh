#!/bin/sh
set -eu
mkdir -p /var/lib/studio-media
chown studio:studio /var/lib/studio-media
chmod 0700 /var/lib/studio-media
mkdir -p /var/lib/systemd/linger
touch /var/lib/systemd/linger/studio
STUDIO_MEDIA_ENV_FILE=/run/studio-media.env /opt/node/bin/node -e '
const fs=require("node:fs");
const keys=["STUDIO_MEDIA_STUDIO_ID","STUDIO_MEDIA_ADMIN_SECRET","STUDIO_MEDIA_INTAKE_QUOTA_BYTES","STUDIO_MEDIA_ORIGINAL_QUOTA_BYTES","STUDIO_MEDIA_DERIVED_QUOTA_BYTES","STUDIO_MEDIA_CONTAINER_MODE","STUDIO_MEDIA_BIND_HOST","STUDIO_MEDIA_PORT","STUDIO_MEDIA_DATA_DIRECTORY","STUDIO_MEDIA_ANALYSIS_RUNTIME_DIRECTORY","STUDIO_MEDIA_ANALYSIS_CONCURRENCY","STUDIO_MEDIA_WORKER_RUNTIME_DIRECTORY","STUDIO_MEDIA_REVIEW_UI_DIRECTORY","STUDIO_MEDIA_ALLOWED_HOSTS"];
const quote=value=>"\""+value.replaceAll("\\","\\\\").replaceAll("\"","\\\"")+"\"";
for(const key of ["STUDIO_MEDIA_STUDIO_ID","STUDIO_MEDIA_ADMIN_SECRET"])if(!process.env[key])throw Error("required_environment_missing");
const body=keys.filter(key=>process.env[key]!==undefined).map(key=>key+"="+quote(process.env[key])).join("\n")+"\n";
fs.writeFileSync(process.env.STUDIO_MEDIA_ENV_FILE,body,{mode:0o600,flag:"wx"});
'
exec "$@"
