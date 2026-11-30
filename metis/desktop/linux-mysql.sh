#!/usr/bin/env bash
# Stage the redistributable server files from the official MySQL Linux image.
set -euo pipefail
runtime=${1:?Pass a new empty output directory}
image=${METIS_MYSQL_IMAGE:-mysql:8.4}
mkdir -m 700 "$runtime"
container=$(docker create "$image")
trap 'docker rm -v "$container" >/dev/null' EXIT
mkdir -p "$runtime"/{sbin,lib64,share}
docker cp "$container:/usr/sbin/mysqld" "$runtime/sbin/"
docker cp "$container:/usr/lib64/mysql" "$runtime/lib64/"
docker cp -L "$container:/usr/lib64/libaio.so.1" "$runtime/lib64/libaio.so.1"
docker cp "$container:/usr/share/mysql-8.4" "$runtime/share/"
docker cp "$container:/usr/share/doc/mysql-community-server-minimal" "$runtime/share/"
docker cp "$container:/usr/share/licenses/libaio" "$runtime/share/"
docker image inspect "$image" --format '{{join .RepoDigests "\n"}}' > "$runtime/IMAGE_DIGEST"
